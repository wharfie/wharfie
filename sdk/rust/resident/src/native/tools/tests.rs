//! A fake transport and synthetic programs. Nothing here uses a network.
use super::*;
use crate::native::manifest::Manifest;
use std::{
    cell::Cell,
    os::unix::fs::{PermissionsExt, symlink},
};

const URL: &str = "https://downloads.example/vendor?build=1&os=$(id)";

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// The start of a program for this platform, or for the other architecture.
fn program(native: bool) -> Vec<u8> {
    let arm = cfg!(target_arch = "aarch64") == native;
    let mut bytes = vec![0; 64];
    if cfg!(target_os = "linux") {
        bytes[..6].copy_from_slice(b"\x7fELF\x02\x01");
        bytes[18] = if arm { 183 } else { 62 };
    } else {
        bytes[..4].copy_from_slice(&[0xcf, 0xfa, 0xed, 0xfe]);
        bytes[4..8].copy_from_slice(&[if arm { 12 } else { 7 }, 0, 0, 1]);
    }
    bytes
}

fn manifest(tools: Value) -> Result<Manifest> {
    let manifest = json!({
        "kind": "wharfie.native-app", "schemaVersion": 1, "app": {"id": "app"}, "tools": tools,
    });
    Manifest::parse(&manifest.to_string(), std::iter::empty())
}

fn declaration(version: &str, bytes: &[u8]) -> Value {
    json!({
        "version": version,
        "sources": {PLATFORM: {"url": URL, "sha256": sha256(bytes)}},
        "login": ["auth", "login"],
        "check": ["auth", "status"],
    })
}

fn tools(version: &str, bytes: &[u8]) -> Result<Tools> {
    let manifest = manifest(json!({"vendor": declaration(version, bytes)}))?;
    Ok(Tools::new(manifest.app_id(), manifest.tools()))
}

fn serve(bytes: &[u8]) -> impl Fn(&str, &mut dyn Write) -> Result<()> {
    move |url, out| {
        assert_eq!(url, URL);
        // A server can split it anywhere.
        Ok(bytes.chunks(7).try_for_each(|part| out.write_all(part))?)
    }
}

fn offline(_: &str, _: &mut dyn Write) -> Result<()> {
    panic!("nothing may be downloaded")
}

fn base(root: &Path) -> PathBuf {
    root.join("wharfie/tools/app/vendor")
}

fn chmod(path: &Path, mode: u32) -> Result<()> {
    Ok(fs::set_permissions(path, fs::Permissions::from_mode(mode))?)
}

/// Write a script from another process, so that no child of a concurrent test
/// can hold it open for writing while it starts.
fn script(path: &Path, text: &str) -> Result<()> {
    let status = Command::new("/bin/sh")
        .args(["-c", "umask 077; printf %s \"$2\" > \"$1\"", "write"])
        .arg(path)
        .arg(text)
        .status()?;
    ensure!(status.success(), "write a script");
    chmod(path, 0o500)
}

/// Put a script where an installed program would be.
fn installed(root: &Path, text: &str) -> Result<Tools> {
    let version = base(root).join("versions/1.0.0");
    for directory in [version.clone(), base(root).join("home")] {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(directory)?;
    }
    script(&version.join("vendor"), text)?;
    tools("1.0.0", text.as_bytes())
}

#[test]
fn a_declaration_is_strict_and_part_of_the_revision() -> Result<()> {
    let valid = || declaration("1.0.0", b"");
    let revision = |tool: Value| -> Result<String> {
        let manifest = manifest(json!({"vendor": tool}))?;
        Ok(crate::native::ids::revision(&manifest.value, "exe"))
    };
    let mut other = valid();
    other["sources"][PLATFORM]["sha256"] = json!("0".repeat(64));
    assert_ne!(revision(valid())?, revision(other)?);
    for version in ["2", "2026.12.28", "1.0.0-rc.1+build_5"] {
        revision(declaration(version, b""))?;
    }
    let mut plain = valid();
    let fields = plain.as_object_mut().unwrap();
    fields.remove("login");
    revision(json!(fields))?;
    fields.remove("check");
    revision(json!(fields))?;

    for bad in [Value::Null, json!({}), json!({"vendor": null})] {
        assert!(manifest(bad).is_err());
    }
    let many: serde_json::Map<_, _> = (0..17).map(|n| (format!("t{n}"), valid())).collect();
    assert!(manifest(json!(many)).is_err());
    for name in ["", "..", "a/b", "A", "a_b", "a.b", "-a", "a b", "a\0"] {
        assert!(manifest(json!({name: valid()})).is_err(), "{name:?}");
    }
    let source = "sources";
    let long = "1".repeat(65);
    let cases = [
        ("version", json!("")),
        ("version", json!("..")),
        ("version", json!(".partial")),
        ("version", json!("1/../../home")),
        ("version", json!("1 0")),
        ("version", json!("1\n")),
        ("version", json!("latest\0")),
        ("version", json!(long)),
        ("version", json!(1)),
        (source, json!({})),
        (source, json!({"linux-aarch64": valid()[source][PLATFORM]})),
        ("login", Value::Null),
        ("login", json!([])),
        ("login", json!("auth login")),
        ("login", json!(["auth", ""])),
        ("check", json!(["auth\n"])),
        ("check", json!(vec!["a"; 33])),
        ("command", json!("sh")),
    ];
    for (field, value) in cases {
        let mut tool = valid();
        tool[field] = value;
        assert!(revision(tool.clone()).is_err(), "{tool}");
    }
    let mut unchecked = valid();
    unchecked.as_object_mut().unwrap().remove("check");
    assert!(revision(unchecked).is_err());

    for (field, value) in [
        ("url", "http://downloads.example/sentinel"),
        ("url", "file:///sentinel"),
        ("url", "HTTPS://downloads.example/sentinel"),
        ("url", "https://"),
        ("url", "https:///sentinel"),
        ("url", "https://user:sentinel@downloads.example/a"),
        ("url", "https://downloads.example/{a,sentinel}"),
        ("url", "https://downloads.example/sentinel#a"),
        ("url", "https://downloads.example/sentinel -o x"),
        ("url", "https://downloads.example/sentinel\n"),
        ("sha256", ""),
        ("sha256", &"A".repeat(64)),
        ("sha256", &"a".repeat(63)),
        ("extract", "sentinel"),
    ] {
        let mut tool = valid();
        tool[source][PLATFORM][field] = json!(value);
        let error = format!("{:#}", revision(tool).unwrap_err());
        assert!(!error.contains("sentinel"), "{error}");
    }
    Ok(())
}

#[test]
fn an_install_is_private_repeatable_and_keeps_the_home_of_every_version() -> Result<()> {
    let parent = tempfile::tempdir()?;
    let root = parent.path().join("data");
    let bytes = program(true);
    let first = tools("1.0.0", &bytes)?;
    assert_eq!(
        first.health(&root, true)[0].status,
        ToolStatus::NotInstalled
    );
    assert!(first.environment(&root).is_err());
    assert!(!root.exists(), "looking must create nothing");

    let receipt = first.install(&root, &serve(&bytes))?;
    let base = base(&root.canonicalize()?);
    let path = base.join("versions/1.0.0/vendor");
    assert_eq!(receipt["tools"][0]["status"], "installed");
    assert_eq!(receipt["tools"][0]["path"], json!(path));
    assert_eq!(fs::read(&path)?, bytes);
    assert_eq!(path.metadata()?.mode() & 0o777, 0o500);
    for directory in [&base, &base.join("home"), path.parent().unwrap()] {
        assert_eq!(directory.metadata()?.mode() & 0o777, 0o700);
    }
    assert_eq!(
        first.environment(&root)?,
        [
            ("WHARFIE_TOOL_PATH_VENDOR".into(), path.clone()),
            ("WHARFIE_TOOL_HOME_VENDOR".into(), base.join("home")),
        ]
    );
    #[cfg(feature = "mcp")]
    {
        assert!(first.server_environment(None).is_err());
        assert_eq!(
            first.server_environment(Some(&root))?,
            first.environment(&root)?
        );
    }

    let login = base.join("home/session");
    fs::write(&login, "signed in")?;
    let again = tools("1.0.0", &bytes)?.install(&root, &offline)?;
    assert_eq!(again["tools"][0]["status"], "unchanged");

    let next_bytes = [bytes, vec![1]].concat();
    let next = tools("1.1.0", &next_bytes)?;
    next.install(&root, &serve(&next_bytes))?;
    assert_eq!(
        next.locate(&root, "vendor")?.unwrap().home(),
        base.join("home")
    );
    assert_eq!(fs::read_to_string(&login)?, "signed in");
    // The previous revision still finds its own version.
    first.environment(&root)?;
    Ok(())
}

#[test]
fn a_failed_or_interrupted_download_leaves_nothing_to_run() -> Result<()> {
    let root = tempfile::tempdir()?;
    let bytes = program(true);
    let tool = tools("1.0.0", &bytes)?;
    let versions = base(root.path()).join("versions");
    let refused = |tool: &Tools, fetch: Fetch, reason: &str| -> Result<()> {
        let error = format!("{:#}", tool.install(root.path(), fetch).unwrap_err());
        assert!(error.contains(reason), "{error}");
        assert_eq!(fs::read_dir(&versions)?.count(), 0);
        let status = tool.health(root.path(), true)[0].status;
        assert_eq!(status, ToolStatus::NotInstalled);
        Ok(())
    };
    let mut changed = bytes.clone();
    changed[40] ^= 1;
    refused(&tool, &serve(&changed), "pinned sha256")?;
    refused(&tool, &serve(&bytes[..63]), "pinned sha256")?;
    refused(&tool, &serve(b""), "pinned sha256")?;
    let broken = |_: &str, out: &mut dyn Write| {
        out.write_all(&bytes)?;
        bail!("connection lost")
    };
    refused(&tool, &broken, "connection lost")?;
    // These match their pins, but this platform can't run them.
    for wrong in [&program(false)[..], b"#!/bin/sh\n", b"\x1f\x8b\x08", b""] {
        let tool = tools("1.0.0", wrong)?;
        refused(&tool, &serve(wrong), "not a ")?;
    }
    let mut elsewhere = declaration("1.0.0", &bytes);
    let other = PLATFORMS.iter().find(|name| **name != PLATFORM).unwrap();
    elsewhere["sources"] = json!({*other: elsewhere["sources"][PLATFORM]});
    let manifest = manifest(json!({"vendor": elsewhere}))?;
    let elsewhere = Tools::new("app", manifest.tools());
    assert!(elsewhere.install(root.path(), &offline).is_err());
    assert_eq!(
        elsewhere.health(root.path(), true)[0].status,
        ToolStatus::UnsupportedPlatform
    );

    // A killed installer leaves this behind, and holds no lock.
    let partial = versions.join(".partial");
    fs::DirBuilder::new().mode(0o700).create(&partial)?;
    fs::write(partial.join("vendor"), "half")?;
    let lock = File::open(base(root.path()))?;
    lock.lock()?;
    let busy = tool.install(root.path(), &offline).unwrap_err();
    assert!(format!("{busy:#}").contains("another process"), "{busy:#}");
    assert!(partial.exists());
    lock.unlock()?;
    tool.install(root.path(), &serve(&bytes))?;
    assert_eq!(fs::read_dir(&versions)?.count(), 1);

    let file = tempfile::tempfile()?;
    let mut limited = Limited {
        file: &file,
        left: 4,
    };
    limited.write_all(b"1234")?;
    assert!(limited.write_all(b"5").is_err());
    assert_eq!(file.metadata()?.len(), 4);
    Ok(())
}

#[test]
fn anything_unexpected_in_place_of_a_tool_is_refused_and_kept() -> Result<()> {
    let bytes = program(true);
    let other = [&bytes[..], b"changed"].concat();
    let case = |change: &dyn Fn(&Path, &Path) -> Result<()>| -> Result<()> {
        let root = tempfile::tempdir()?;
        let tool = tools("1.0.0", &bytes)?;
        tool.install(root.path(), &serve(&bytes))?;
        change(root.path(), &base(root.path()).join("versions/1.0.0"))?;
        // Also in a process that saw the right file before.
        for tool in [&tool, &tools("1.0.0", &bytes)?] {
            assert_eq!(
                tool.health(root.path(), true)[0].status,
                ToolStatus::Invalid
            );
            assert!(tool.environment(root.path()).is_err());
            assert!(tool.login(root.path(), "vendor").is_err());
            assert!(tool.install(root.path(), &offline).is_err());
        }
        Ok(())
    };
    case(&|_, version| {
        // The same size, in place, as a tool that updates itself might do.
        let path = version.join("vendor");
        chmod(&path, 0o700)?;
        let mut changed = bytes.clone();
        changed[40] ^= 1;
        fs::write(&path, changed)?;
        chmod(&path, 0o500)
    })?;
    case(&|_, version| {
        fs::write(version.join("new"), &other)?;
        chmod(&version.join("new"), 0o500)?;
        Ok(fs::rename(version.join("new"), version.join("vendor"))?)
    })?;
    case(&|_, version| Ok(fs::remove_file(version.join("vendor"))?))?;
    case(&|_, version| chmod(&version.join("vendor"), 0o555))?;
    case(&|_, version| chmod(&version.join("vendor"), 0o400))?;
    case(&|root, version| {
        Ok(fs::hard_link(
            version.join("vendor"),
            root.join("second-name"),
        )?)
    })?;
    // The right bytes behind a link are refused at every level.
    case(&|root, version| {
        fs::rename(version.join("vendor"), root.join("moved"))?;
        Ok(symlink(root.join("moved"), version.join("vendor"))?)
    })?;
    for level in [
        "wharfie",
        "wharfie/tools",
        "wharfie/tools/app",
        "wharfie/tools/app/vendor",
        "wharfie/tools/app/vendor/versions",
        "wharfie/tools/app/vendor/versions/1.0.0",
        "wharfie/tools/app/vendor/home",
    ] {
        case(&|root, _| {
            fs::rename(root.join(level), root.join("moved"))?;
            Ok(symlink(root.join("moved"), root.join(level))?)
        })?;
        case(&|root, _| chmod(&root.join(level), 0o750))?;
    }
    case(&|root, _| chmod(root, 0o777))
}

#[test]
fn a_status_check_is_bounded_and_sees_only_its_own_home() -> Result<()> {
    let root = tempfile::tempdir()?;
    let check = |text: &str, patience| -> Result<ToolStatus> {
        let _ = fs::remove_dir_all(root.path().join("wharfie"));
        let tool = installed(root.path(), text)?;
        Ok(tool.probe_all(root.path(), Some(patience))[0].status)
    };
    let patience = Duration::from_secs(30);
    // Cargo sets the last of these for every test.
    let clean = "#!/bin/sh\n\
        [ \"$*\" = 'auth status' ] && [ \"$HOME\" -ef . ] && [ ! -t 0 ] && ! read line &&\n\
        [ \"$PATH\" = /usr/bin:/bin:/usr/sbin:/sbin ] && [ -z \"$CARGO_MANIFEST_DIR\" ]\n";
    assert_eq!(check(clean, patience)?, ToolStatus::Ready);
    assert_eq!(
        check("#!/bin/sh\nexit 3\n", patience)?,
        ToolStatus::CheckFailed
    );
    assert_eq!(
        check("#!/nonexistent\n", patience)?,
        ToolStatus::CheckFailed
    );
    // Neither endless output nor a child can hold it up.
    for text in [
        "#!/bin/sh\nwhile :; do echo private; done\n",
        "#!/bin/sh\n/bin/sleep 60 &\nwait\n",
    ] {
        let started = Instant::now();
        let status = check(text, Duration::from_millis(300))?;
        assert_eq!(status, ToolStatus::CheckTimedOut);
        assert!(started.elapsed() < Duration::from_secs(20));
    }
    Ok(())
}

#[test]
fn curl_gets_one_literal_url_and_only_https() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let fake = directory.path().join("curl");
    let run = |text: &str, out: &mut dyn Write| -> Result<()> {
        let _ = fs::remove_file(&fake);
        script(&fake, text)?;
        curl(&fake, URL, out)
    };
    let mut out = Vec::new();
    run(
        "#!/bin/sh\nprintf '%s\\n' \"$HOME$CARGO_MANIFEST_DIR\" \"$@\"\n",
        &mut out,
    )?;
    let text = String::from_utf8(out)?;
    let lines: Vec<_> = text.lines().collect();
    assert_eq!(lines[..2], ["", "--disable"]);
    assert_eq!(lines[lines.len() - 2..], ["--url", URL]);
    for option in [
        "--proto\n=https\n",
        "--proto-redir\n=https\n",
        "--globoff\n",
    ] {
        assert!(text.contains(option), "{text}");
    }
    assert!(run("#!/bin/sh\necho partial\nexit 22\n", &mut io::sink()).is_err());
    // It must not wait for a server that never stops sending.
    let written = Cell::new(0);
    struct Full<'a>(&'a Cell<usize>);
    impl Write for Full<'_> {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.set(self.0.get() + bytes.len());
            Err(io::Error::other("full"))
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let endless = "#!/bin/sh\nwhile :; do echo more; done\n";
    assert!(run(endless, &mut Full(&written)).is_err());
    assert!(written.get() > 0);
    assert!(curl(&directory.path().join("missing"), URL, &mut io::sink()).is_err());
    Ok(())
}

#[test]
fn only_a_program_for_this_platform_is_native() {
    assert!(is_native(&program(true)));
    assert!(!is_native(&program(false)));
    for length in [0, 3, 7] {
        assert!(!is_native(&program(true)[..length]));
    }
    let universal = |count: u32, cpus: &[u8]| {
        let mut bytes = [&[0xca, 0xfe, 0xba, 0xbe][..], &count.to_be_bytes()].concat();
        for cpu in cpus {
            bytes.extend([1, 0, 0, *cpu]);
            bytes.extend([0; 16]);
        }
        bytes
    };
    let (this, other) = if cfg!(target_arch = "aarch64") {
        (12, 7)
    } else {
        (7, 12)
    };
    let mac = cfg!(target_os = "macos");
    assert_eq!(is_native(&universal(2, &[other, this])), mac);
    assert!(!is_native(&universal(1, &[other, this])));
    assert!(!is_native(&universal(65, &[this])));
    assert!(!is_native(&universal(2, &[])));
}
