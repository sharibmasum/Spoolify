# Dataset and PDS browser

Sign in as an operator or admin and open **Datasets**. Choose an environment,
then choose a partitioned dataset and one of its members. The member opens in
the same read-only `OutputViewer` dialog that displays job spool text. Use
**Close** or Escape to return to the member list, and **Back to datasets** to
choose another dataset.

The page selects from the signed-in user's organization environments. Each
catalog, member list, and content request passes the selected environment ID.
Switching environments resets the selection. The API uses the configured
mainframe account and enforces access on each request. See the
[dataset API contract](api.md#dataset-browser) for paths and shapes.

For a local demo, run the mock server on port 4000 and the web dev server
on port 5173. Log in with `TESTER` and any nonempty mock password. Open
**Datasets**, select `DEMO.JCL` and then `HELLO`. The viewer should display
the sample JCL containing `IEFBR14`.
