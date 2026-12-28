import process from 'node:process';
import { main } from './macos-upgrade/cli.js';

process.exitCode = await main(process.argv.slice(2));
