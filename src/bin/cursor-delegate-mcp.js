#!/usr/bin/env node
process.env.DELEGATE_ENGINE = "cursor";
await import("../server.js");