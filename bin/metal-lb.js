#!/usr/bin/env node

const { startFromEnv } = require("../src/index");

startFromEnv().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
