//! Node-free applications, run as an operator runs them: with an empty
//! environment and a `PATH` that holds no programs.
mod activities;
mod cutoff;
mod defaults;
mod effects;
mod environment;
mod health;
mod interruption;
mod jobs;
mod layout;
mod operations;
mod recovery;
mod retries;
mod service;
mod steady_file;
mod support;
mod tools;
mod triggers;
mod writers;

const STEADY: &str = env!("CARGO_BIN_EXE_fixture-steady-file");
const TYPED: &str = env!("CARGO_BIN_EXE_typed-workflows");
const TYPED_V2: &str = env!("CARGO_BIN_EXE_typed-workflows-v2");
const CRASH: &str = env!("CARGO_BIN_EXE_workflow-crash");
const TRIGGERED: &str = env!("CARGO_BIN_EXE_triggered");
const TRIGGERED_V2: &str = env!("CARGO_BIN_EXE_triggered-v2");
