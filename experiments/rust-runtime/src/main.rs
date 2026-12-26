#[cfg(feature = "bundled-node")]
mod node_image;
#[cfg(all(test, wharfie_app = "steady-file-demo"))]
mod tests;
mod worker;

use anyhow::Result;
use std::{env, process::ExitCode};

fn main() -> Result<ExitCode> {
    let args: Vec<_> = env::args().skip(1).collect();
    match args.as_slice() {
        [reserved, args @ ..] if reserved == "wharfie" => {
            wharfie_resident::operate(&worker::Node, args)
        }
        args => worker::cli(args),
    }
}
