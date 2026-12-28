//! The same CLI, mapper and activities, hosted by Rust in this executable.
use std::process::ExitCode;

fn main() -> ExitCode {
    let manifest = steady_file_example::manifest().to_string();
    wharfie_resident::run(steady_file_example::app(), &manifest)
}
