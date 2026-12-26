//! Print `wharfie.app.json` for the platform this was built for.
use std::process::ExitCode;

fn main() -> ExitCode {
    let manifest = steady_file_example::manifest();
    if manifest.get("target").is_none() {
        eprintln!("Build on macOS arm64, or on glibc Linux x64 or arm64.");
        return ExitCode::FAILURE;
    }
    println!("{manifest:#}");
    ExitCode::SUCCESS
}
