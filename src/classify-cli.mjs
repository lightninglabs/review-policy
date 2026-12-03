// Entry point: `node classify.mjs` in a workflow step.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runClassify } from './classify.mjs';

export async function classifyCli() {
  try {
    await runClassify();
  } catch (err) {
    console.error(`::error::review-policy/classify: ${err.message}`);
    process.exitCode = 1;
  }
}

const invoked = process.argv[1] && realpathSync(process.argv[1]);
if (invoked && invoked === realpathSync(fileURLToPath(import.meta.url))) await classifyCli();
