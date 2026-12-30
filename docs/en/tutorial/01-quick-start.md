# Start the stack and verify a device

1. Follow [installation and quick start](../../../README.md#quick-start) on `teams`. Wait for the client and console URLs in the terminal.
2. Open [Control](http://127.0.0.1:45830) as `admin` with the password in `.demo-data/local-admin-password`. If you set `ICODE_DEMO_DATA`, read it from that directory.
3. Match the device entry to the node ID printed at startup. Open the [client](http://127.0.0.1:45833) and check that the project workspace loads.
4. Press Ctrl+C in the terminal to shut down. For persistent data, set up [PostgreSQL](../../../operations/applications/deployment/docs/postgres.md) before starting.

For an existing Control store, supply the existing `ICODE_DEMO_USER` and `ICODE_DEMO_PASSWORD`. Startup preserves the existing password. Check ports 45830, 45831, 45833 and 45840 and the database connection if startup fails. Never include passwords or full connection strings in an issue.
