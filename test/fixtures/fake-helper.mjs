#!/usr/bin/env node
// Stands in for native/bin/jpilot-mac-sync-helper in tests. Reads the job file and answers from the JSON file
// named by CLIE_FAKE_HELPER: { "<mode>[:<kind>]": response }. A response with an "error" key exits 2, like the real helper.
import fs from 'node:fs';
const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const answers = JSON.parse(fs.readFileSync(process.env.CLIE_FAKE_HELPER, 'utf8'));
const res = answers[job.kind ? `${job.mode}:${job.kind}` : job.mode] ?? { error: { code: 'usage', message: `no answer for ${job.mode}` } };
if (process.env.CLIE_FAKE_HELPER_LOG) fs.appendFileSync(process.env.CLIE_FAKE_HELPER_LOG, JSON.stringify(job) + '\n');
console.log(JSON.stringify(res));
process.exit(res.error ? 2 : 0);
