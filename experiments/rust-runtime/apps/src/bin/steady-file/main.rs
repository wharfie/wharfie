//! The SDK's `steady-file` example, unchanged, with the resident built in.
use std::process::ExitCode;

fn main() -> ExitCode {
    let manifest = steady_file_example::manifest().to_string();
    wharfie_resident::run(steady_file_example::app(), &manifest)
}
