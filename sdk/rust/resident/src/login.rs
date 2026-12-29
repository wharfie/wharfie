//! The macOS GUI login that this process belongs to, identified as
//! `macos-login-session.js` does. A process ID, a launch time or an epoch
//! can't identify a login, so compare the audit session of this process with
//! that of the user's Aqua session.
//!
//! A launchd report can contain private environment values. It stays in memory,
//! and whatever is wrong with one, no error here says what it contained.
use crate::native::ids;
use anyhow::{Context, Result, ensure};
use std::{
    ffi::OsStr,
    io::Read,
    process::{Command, ExitStatus, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const LIMIT: Duration = Duration::from_secs(3);
const MAX_REPORT: u64 = 1024 * 1024;

fn number(line: &str, label: &str) -> Option<u32> {
    let digits = line.strip_prefix(label)?;
    let all = !digits.is_empty() && digits.bytes().all(|c| c.is_ascii_digit());
    digits.parse().ok().filter(|_| all)
}

/// The audit session in the only security context of a report, if that context
/// belongs to `uid`.
fn audit_session(report: &str, uid: u32) -> Option<u32> {
    let lines: Vec<_> = report.split('\n').collect();
    let mut contexts = lines.windows(4).filter_map(|lines| {
        let [first, user, session, last] = lines else {
            return None;
        };
        (*first == "\tsecurity context = {" && *last == "\t}")
            .then(|| Some((number(user, "\t\tuid = ")?, number(session, "\t\tasid = ")?)))
            .flatten()
    });
    let (user, session) = contexts.next()?;
    // Neither value is the ID of a session.
    let known = session != 0 && session != u32::MAX;
    (contexts.next().is_none() && user == uid && known).then_some(session)
}

fn is_boot(boot: &str) -> bool {
    let mut words = boot.split('-');
    [8, 4, 4, 4, 12].iter().all(|length| {
        let word = words.next().unwrap_or_default();
        word.len() == *length && word.bytes().all(|c| c.is_ascii_hexdigit())
    }) && words.next().is_none()
        && boot.bytes().any(|c| c != b'0' && c != b'-')
}

/// Identify a login from launchd's reports about a process and about the GUI
/// domain of its user.
fn identify(uid: u32, boot: &str, process: &str, gui: &str) -> Option<String> {
    let has = |report: &str, line| report.split('\n').any(|other| other == line);
    let genuine = uid != 0
        && is_boot(boot)
        && has(process, "\ttype = pid")
        && has(gui, "\ttype = login")
        && has(gui, "\tsession = Aqua");
    let session = audit_session(process, uid).filter(|_| genuine)?;
    (audit_session(gui, uid) == Some(session))
        .then(|| ids::login_session(uid, &boot.to_ascii_lowercase(), session))
}

/// Read what a program of the system prints. It gets no environment, and
/// neither its time nor its output is unlimited.
fn read(program: &str, arguments: &[&str], limit: Duration) -> Option<String> {
    let (status, output) = system_command(program, arguments, limit)?;
    status.success().then_some(output)
}

pub(crate) fn system_command(
    program: &str,
    arguments: &[&str],
    limit: Duration,
) -> Option<(ExitStatus, String)> {
    capture(clean(program).args(arguments), limit)
}

/// A program of the system that inherits no variable of the caller.
pub(crate) fn clean(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    command.env_clear().env("LC_ALL", "C").env("PATH", "");
    command
}

pub(crate) fn capture(command: &mut Command, limit: Duration) -> Option<(ExitStatus, String)> {
    let started = Instant::now();
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let (sender, output) = mpsc::channel();
    let stdout = child.stdout.take();
    // This ends with the program, which can't outlive this function.
    let reader = thread::Builder::new().spawn(move || {
        let mut bytes = Vec::new();
        let read = stdout?.take(MAX_REPORT + 1).read_to_end(&mut bytes);
        sender.send(bytes).ok().filter(|()| read.is_ok())
    });
    let bytes = output.recv_timeout(limit).ok();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if bytes.is_some() && started.elapsed() < limit => {
                thread::sleep(Duration::from_millis(1));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let bytes = bytes.filter(|bytes| bytes.len() as u64 <= MAX_REPORT)?;
    let complete = reader.ok()?.join().ok()?.is_some();
    let status = status?;
    complete.then(|| (status, String::from_utf8_lossy(&bytes).into_owned()))
}

/// Identify the login of this process. It can't change while the process runs.
pub(crate) fn session() -> Result<String> {
    let uid = rustix::process::geteuid().as_raw();
    ensure!(
        cfg!(target_os = "macos") && uid != 0,
        "runAtLogin requires a macOS GUI user session"
    );
    let print = |domain: String| read("/bin/launchctl", &["print", &domain], LIMIT);
    let identified = || {
        identify(
            uid,
            read("/usr/sbin/sysctl", &["-n", "kern.bootsessionuuid"], LIMIT)?.trim(),
            &print(format!("pid/{}", std::process::id()))?,
            &print(format!("gui/{uid}"))?,
        )
    };
    identified().context("runAtLogin could not confirm the current macOS GUI session")
}

#[cfg(test)]
mod tests {
    use super::*;

    const BOOT: &str = "01234567-89ab-cdef-0123-456789abcdef";

    fn context(uid: u32, asid: &str) -> String {
        format!("\tsecurity context = {{\n\t\tuid = {uid}\n\t\tasid = {asid}\n\t}}")
    }

    fn reports(uid: u32, asid: &str) -> (String, String) {
        let context = context(uid, asid);
        (
            format!("pid/123 = {{\n\ttype = pid\n{context}\n}}"),
            format!("gui/{uid} = {{\n\ttype = login\n\tsession = Aqua\n{context}\n}}"),
        )
    }

    #[test]
    fn a_login_is_the_same_for_every_process_and_only_for_that_login() {
        let (process, gui) = reports(501, "101");
        // What macOSLoginSessionId derives from the same reports.
        let id = "wls1_pIlxjCMLqtnMwV2pcb34LdQjXSeITBOoWV2JRcbKz-8";
        assert_eq!(identify(501, BOOT, &process, &gui).as_deref(), Some(id));
        let other = process.replace("pid/123", "pid/789");
        let upper = BOOT.to_uppercase();
        assert_eq!(identify(501, &upper, &other, &gui).as_deref(), Some(id));

        let another_boot = "12345678-89ab-cdef-0123-456789abcdef";
        let another = identify(501, another_boot, &process, &gui);
        assert!(another.is_some_and(|another| another != id));
        for (uid, asid) in [(502, "101"), (501, "102")] {
            let (process, gui) = reports(uid, asid);
            let another = identify(uid, BOOT, &process, &gui);
            assert!(another.is_some_and(|another| another != id));
        }
    }

    #[test]
    fn a_report_that_does_not_prove_a_gui_login_is_refused() {
        let (process, gui) = reports(501, "101");
        let refused = |uid, boot: &str, process: &str, gui: &str| {
            assert_eq!(identify(uid, boot, process, gui), None, "{process}\n{gui}");
        };
        // Over SSH, the process belongs to another audit session.
        refused(501, BOOT, &reports(501, "102").0, &gui);
        refused(501, BOOT, &process, &reports(502, "101").1);
        refused(502, BOOT, &process, &gui);
        refused(501, BOOT, &gui, &gui);
        refused(501, BOOT, &process, &process);
        refused(501, BOOT, &process, &gui.replace("Aqua", "Background"));
        refused(
            501,
            BOOT,
            &process,
            &gui.replace("type = login", "type = user"),
        );
        // Nested values, and those with anything around them, are others.
        refused(
            501,
            BOOT,
            &process,
            &gui.replace("\tsession", "\t\tsession"),
        );
        refused(501, BOOT, &process, &gui.replace("Aqua", "Aqua (off)"));
        refused(501, BOOT, &process, &format!("{gui}\n{gui}"));
        refused(501, BOOT, &format!("{process}\n{process}"), &gui);
        refused(501, BOOT, "\ttype = pid", &gui);
        refused(501, BOOT, "", "");
        for asid in ["0", "4294967295", "4294967296", "-1", "+101", "", "1 1"] {
            let (process, gui) = reports(501, asid);
            refused(501, BOOT, &process, &gui);
        }
        let (process_0, gui_0) = reports(0, "101");
        refused(0, BOOT, &process_0, &gui_0);
        for boot in [
            "",
            "bad",
            "00000000-0000-0000-0000-000000000000",
            &BOOT[1..],
            &format!("{BOOT}-0"),
            &BOOT.replace('a', "g"),
        ] {
            refused(501, boot, &process, &gui);
        }
    }

    #[test]
    fn a_program_can_neither_hang_nor_flood_the_worker() {
        let shell = |script, limit| read("/bin/sh", &["-c", script], limit);
        let limit = Duration::from_secs(20);
        // Cargo sets the last of these for every test.
        let variables = "echo \"$PATH.$LC_ALL.$CARGO_MANIFEST_DIR\"";
        assert_eq!(shell(variables, limit).as_deref(), Some(".C.\n"));
        assert_eq!(shell("echo partial; exit 1", limit), None);
        assert_eq!(read("/nonexistent", &[], limit), None);
        for (extra, accepted) in [(0, true), (1, false)] {
            let length = (MAX_REPORT + extra).to_string();
            let report = read("/usr/bin/head", &["-c", &length, "/dev/zero"], limit);
            assert_eq!(report.is_some(), accepted, "{length} bytes");
        }
        let flood = "while :; do echo 0123456789012345678901234567890123456789; done";
        assert_eq!(shell(flood, limit), None);
        let short = Duration::from_millis(200);
        for script in ["exec /bin/sleep 60", "exec >&-; exec /bin/sleep 60"] {
            let started = Instant::now();
            assert_eq!(shell(script, short), None);
            assert!(started.elapsed() < Duration::from_secs(10), "{script}");
        }
    }

    /// Only the person at this Mac knows if a GUI login is expected here. It
    /// must be the same one each time, or be refused without a reason that
    /// quotes a report.
    #[test]
    fn the_real_session_is_stable_or_refused() {
        match session() {
            Ok(id) => {
                assert!(cfg!(target_os = "macos") && id.starts_with("wls1_"));
                assert_eq!(session().unwrap(), id);
            }
            Err(error) => {
                assert_eq!(error.chain().count(), 1);
                assert!(error.to_string().starts_with("runAtLogin "), "{error}");
            }
        }
    }
}
