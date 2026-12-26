//! Node-free applications, run as an operator runs them: with an empty
//! environment and a `PATH` that holds no programs.
mod activities;
mod interruption;
mod recovery;
mod steady_file;
mod support;

const STEADY: &str = env!("CARGO_BIN_EXE_steady-file");
const TYPED: &str = env!("CARGO_BIN_EXE_typed-workflows");
const CRASH: &str = env!("CARGO_BIN_EXE_workflow-crash");
