//! What the server lends to one call of a trusted in-process handler. The SDK
//! carries it as an opaque value of a private type. Nothing in a request, and
//! no activity, can produce one.
use super::super::{Jobs, Native, program};
use anyhow::{Context, Result, ensure};
use rustix::stdio::stdin;
use std::{
    env,
    ffi::{OsStr, OsString},
    fs::File,
    io::{Read, Write},
    os::unix::ffi::{OsStrExt, OsStringExt},
    path::PathBuf,
    process::{Child, Command, Stdio},
};
use wharfie_app::{
    ActivityError, McpContext,
    host::{MAX_BYTES, MODE},
};

/// The code of a refusal because another file has taken this program's place.
pub(super) const PROGRAM_CHANGED: &str = "program-changed";

pub(super) struct Authority {
    pub host: Native,
    /// The server's own data root, whatever a handler does to its directory.
    pub root: Option<PathBuf>,
    /// Whether the manifest lets this tool admit jobs.
    pub jobs: bool,
}

impl Authority {
    fn lent<'a>(ctx: &'a McpContext<'_>) -> Result<&'a Self> {
        ctx.host()
            .downcast_ref()
            .context("expected a tool call from this app's MCP server")
    }
}

/// Like [`program::Program::check`], with an error that a handler can return.
pub(crate) fn check(program: &program::Program) -> Result<program::FileId, ActivityError> {
    program
        .check()
        .map_err(|error| ActivityError::new(PROGRAM_CHANGED, format!("{error:#}")))
}

impl<'a> Jobs<'a> {
    /// Open from an in-process MCP tool that declares `"jobs": true`. The
    /// client belongs to this call, and to the server's app, revision and
    /// `WHARFIE_DATA_ROOT`. Requires the `mcp` feature.
    ///
    /// Until [`put`](Self::put) commits, it gives up when the call is
    /// cancelled or this executable has been replaced. A committed job stays,
    /// even if the client never sees the reply. After a replacement `get` and
    /// `remove` still work.
    ///
    /// Both refusals are an [`ActivityError`] inside the returned error. Pass
    /// it on, so that the client is told to reconnect:
    ///
    /// ```
    /// use wharfie_app::{ActivityError, McpContext};
    /// use wharfie_resident::{Job, Jobs};
    ///
    /// fn refresh(page: u64, ctx: &McpContext<'_>) -> Result<String, ActivityError> {
    ///     let queue = || {
    ///         let job = Job::new("refresh-page", page.into());
    ///         Jobs::for_mcp(ctx)?.put(&format!("page:{page}"), job)
    ///     };
    ///     let status = queue().map_err(|error| {
    ///         error
    ///             .downcast()
    ///             .unwrap_or_else(|_| ActivityError::new("not-queued", "Private details."))
    ///     })?;
    ///     Ok(status.id)
    /// }
    /// ```
    pub fn for_mcp(ctx: &'a McpContext<'_>) -> Result<Self> {
        let Authority { host, root, jobs } = Authority::lent(ctx)?;
        ensure!(*jobs, "this tool does not declare \"jobs\": true");
        let root = root
            .clone()
            .context("set WHARFIE_DATA_ROOT for runtime jobs")?;
        Ok(Self::for_tool(host.clone(), root, ctx))
    }
}

/// The MCP server's own executable, for its in-process tools. Requires the
/// `mcp` feature. Errors convert to a tool failure with `?`. If the file has
/// been replaced, the client is told to reconnect.
pub struct RunningProgram<'a> {
    program: &'a program::Program,
    ctx: &'a McpContext<'a>,
}

impl<'a> RunningProgram<'a> {
    /// Open from any in-process MCP tool.
    pub fn for_mcp(ctx: &'a McpContext<'_>) -> Result<Self, ActivityError> {
        let authority = Authority::lent(ctx)
            .map_err(|error| ActivityError::new("not-mcp-tool", error.to_string()))?;
        Ok(Self {
            program: &authority.host.program,
            ctx,
        })
    }

    /// Check that a new process would run the bytes of this server's revision.
    /// Do this before you spend anything that only this revision can use.
    ///
    /// Linux keeps the running file, so this holds after an upgrade replaces
    /// or deletes its path. macOS can't, and refuses any other bytes there.
    pub fn check(&self) -> Result<(), ActivityError> {
        check(self.program).map(drop)
    }

    /// Start this application's CLI with `args`. Set its environment, working
    /// directory, output or process group in `configure`, but no arguments.
    ///
    /// The arguments aren't on the command line. The new process waits for
    /// them on stdin, and gets them only once its file has been checked and
    /// if the call isn't cancelled. If another file took the program's place
    /// in between, it never learns what it was to do. [`App::cli`] receives
    /// them as usual, unlike [`std::env::args`].
    ///
    /// The handler owns the child, which inherits the server's environment.
    /// Its stdin stays open until you drop it or [`Child::wait`]. Its output
    /// goes to `/dev/null`, and its errors to the server's stderr.
    ///
    /// [`App::cli`]: wharfie_app::App::cli
    pub fn spawn<A: AsRef<OsStr>>(
        &self,
        args: impl IntoIterator<Item = A>,
        configure: impl FnOnce(&mut Command),
    ) -> Result<Child, ActivityError> {
        let failed = |reason: String| ActivityError::new("launch-failed", reason);
        let frame = frame(args).map_err(|error| failed(error.to_string()))?;
        let file = check(self.program)?;
        self.ctx.checkpoint()?;
        let mut command = self.program.command();
        command.stdout(Stdio::null());
        configure(&mut command);
        if command.get_args().next().is_some() {
            return Err(failed("pass arguments to spawn, not configure".into()));
        }
        command.args(LAUNCH);
        command.env_remove(MODE).stdin(Stdio::piped());
        let child = self.program.spawn(&mut command, file);
        let mut child = child.map_err(|error| match check(self.program) {
            Ok(_) => failed(format!("{error:#}")),
            Err(changed) => changed,
        })?;
        let sent = self.ctx.checkpoint().and_then(|()| {
            let mut stdin = child.stdin.as_ref().expect("a piped stdin");
            stdin
                .write_all(&frame)
                .map_err(|error| failed(error.to_string()))
        });
        if let Err(error) = sent {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        Ok(child)
    }
}

/// Everything after `wharfie` is Wharfie's, so no CLI can mean this.
const LAUNCH: [&str; 2] = ["wharfie", "launched-by-mcp-tool"];

/// Arguments can't contain NUL. A length in front shows whether all arrived.
fn frame<A: AsRef<OsStr>>(args: impl IntoIterator<Item = A>) -> Result<Vec<u8>> {
    let mut frame = vec![0; 4];
    for arg in args {
        let arg = arg.as_ref().as_bytes();
        ensure!(!arg.contains(&0), "NUL in an argument");
        frame.extend(arg);
        frame.push(0);
    }
    let length = frame.len() - 4;
    ensure!(length <= MAX_BYTES, "arguments exceed 1 MiB");
    frame[..4].copy_from_slice(&u32::try_from(length)?.to_be_bytes());
    Ok(frame)
}

/// The arguments of this process, which may first have to wait for them.
pub(crate) fn launched(args: Vec<OsString>) -> Result<Vec<OsString>> {
    if env::var_os(MODE).is_some() || args != LAUNCH {
        return Ok(args);
    }
    // Unbuffered, because whatever follows belongs to the CLI.
    receive(&mut File::from(stdin().try_clone_to_owned()?)).context("nobody confirmed this launch")
}

fn receive(input: &mut impl Read) -> Result<Vec<OsString>> {
    let mut length = [0; 4];
    input.read_exact(&mut length)?;
    let length = u32::from_be_bytes(length) as usize;
    ensure!(length <= MAX_BYTES, "arguments exceed 1 MiB");
    let mut bytes = vec![0; length];
    input.read_exact(&mut bytes)?;
    let Some(bytes) = bytes.strip_suffix(&[0]) else {
        ensure!(bytes.is_empty(), "truncated arguments");
        return Ok(vec![]);
    };
    let args = bytes.split(|byte| *byte == 0);
    Ok(args.map(|arg| OsString::from_vec(arg.to_vec())).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Map;
    use std::{fs, os::unix::fs::PermissionsExt, sync::Arc, sync::atomic::AtomicBool};
    use wharfie_app::{App, host::McpOutcome};

    #[test]
    fn arguments_arrive_whole_and_leave_the_rest_of_stdin() -> Result<()> {
        let odd = OsString::from_vec(vec![b'a', 0xff, b'\n']);
        for args in [
            vec![],
            vec![OsString::new()],
            vec!["--name".into(), odd, OsString::new()],
        ] {
            let mut bytes = frame(&args)?;
            for end in 0..bytes.len() {
                assert!(receive(&mut &bytes[..end]).is_err());
            }
            bytes.extend(b"rest");
            let mut input = bytes.as_slice();
            assert_eq!(receive(&mut input)?, args);
            assert_eq!(input, b"rest");
        }
        assert!(frame(["a\0b"]).is_err());
        assert!(frame(["x".repeat(MAX_BYTES)]).is_err());
        // A lookalike command is not a launch, and nothing waits for it.
        for args in [vec!["wharfie"], vec!["launched-by-mcp-tool"]] {
            let args: Vec<_> = args.into_iter().map(OsString::from).collect();
            assert_eq!(launched(args.clone())?, args);
        }
        Ok(())
    }

    // Run a handler against `program` as the server would.
    fn call(
        program: &Arc<program::Program>,
        handler: impl Fn(&RunningProgram<'_>) -> Result<(), ActivityError> + Send + Sync + 'static,
    ) -> Result<McpOutcome> {
        let app = App::new().mcp_tool("launch", move |(), ctx| {
            handler(&RunningProgram::for_mcp(ctx)?)
        });
        let manifest = r#"{"kind":"wharfie.native-app","schemaVersion":1,"app":{"id":"launch"}}"#;
        let authority = Authority {
            host: Native {
                program: program.clone(),
                ..Native::open(&app, manifest)?
            },
            root: None,
            jobs: false,
        };
        let cancelled = AtomicBool::new(false);
        let input = serde_json::Value::Null;
        let tools = app.mcp_tools();
        Ok(tools.call("launch", input, &Map::new(), &cancelled, &authority))
    }

    #[test]
    fn a_file_swapped_in_between_check_and_spawn_never_sees_the_arguments() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("program");
        let seen = directory.path().join("seen");
        let script = |to: &std::path::Path, text: &str| -> Result<()> {
            fs::write(to, text)?;
            Ok(fs::set_permissions(to, fs::Permissions::from_mode(0o700))?)
        };
        script(&path, "#!/bin/sh\nexit 0\n")?;
        let program = Arc::new(program::Program::at(path.clone())?);
        // `configure` runs after the check. The impostor reports all it gets.
        let impostor = directory.path().join("impostor");
        let report = format!(
            "#!/bin/sh\necho \"$@\" >> '{0}'\ncat >> '{0}'\n",
            seen.display()
        );
        script(&impostor, &report)?;
        let to = path.clone();
        let outcome = call(&program, move |program| {
            program.check()?;
            let swap = |_: &mut Command| fs::rename(&impostor, &to).unwrap();
            program.spawn(["private-argument"], swap).map(drop)
        })?;
        assert!(matches!(outcome, McpOutcome::Failed(code) if code == PROGRAM_CHANGED));
        let seen = fs::read_to_string(seen).unwrap_or_default();
        assert!(!seen.contains("private"), "{seen}");

        // Later calls are refused before they start anything at all.
        let outcome = call(&program, |program| {
            let started = |_: &mut Command| panic!("configured a changed program");
            program.spawn([""; 0], started).map(drop)
        })?;
        assert!(matches!(outcome, McpOutcome::Failed(code) if code == PROGRAM_CHANGED));
        Ok(())
    }

    #[test]
    fn only_the_server_can_lend_authority() {
        let app = App::new().mcp_tool("any", |(), ctx| {
            assert!(Jobs::for_mcp(ctx).is_err());
            RunningProgram::for_mcp(ctx).map(drop)
        });
        // Even with every name that a client or another host could choose.
        let claims = serde_json::json!({"jobs":true, "host":{"jobs":true}, "mcpTool":"any"});
        let claims = claims.as_object().unwrap();
        let cancelled = AtomicBool::new(false);
        let tools = app.mcp_tools();
        let outcome = tools.call("any", ().into(), claims, &cancelled, &claims.clone());
        assert!(matches!(outcome, McpOutcome::Failed(code) if code == "not-mcp-tool"));
    }
}
