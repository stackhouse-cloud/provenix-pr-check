'use strict'

const { run, consoleLog } = require('./run')

run({ env: process.env }).then(
  code => {
    process.exitCode = code
  },
  err => {
    consoleLog.error(err.message)
    process.exitCode = 1
  },
)
