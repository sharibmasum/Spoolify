# Setup

Follow this top to bottom. At the end you'll have submitted a job to a real mainframe and read its output.

## 1. Before you start

- Install Git, Node.js (22.11 or newer; the Zowe CLI needs it), and VS Code (or your preferred editor).
- Make a GitHub account if you don't have one, and send the project lead your username.
- Make a free [IBM Z Xplore](https://www.ibm.com/z/resources/zxplore) account and start the Fundamentals challenges.

## 2. Clone and install

```bash
git clone https://github.com/sharibmasum/Spoolify.git
cd Spoolify/server && npm install
cd ../web && npm install
```

## 3. Connect to the mainframe

For now we use the **IBM Z Xplore** system. Its z/OSMF (the REST API Spoolify talks to) is enabled.

| Setting | Value |
|---|---|
| Host | `204.90.115.200` |
| z/OSMF port | `10443` |
| Login | your Z Xplore user ID (`Z` + digits) and its mainframe password |

Your user ID is shown in the Z Xplore portal. The password is your **mainframe** password, not your IBMid password
(the one you use to sign in to the Z Xplore website).

### Install the Zowe CLI

```bash
npm install -g @zowe/cli@zowe-v3-lts
zowe --version
```

### Create your Zowe profile

Run these once. They create `~/.zowe/zowe.config.json` on your machine (not in the repo).

```bash
zowe config init --global-config --prompt false
zowe config set profiles.global_base.properties.host 204.90.115.200 --global-config
zowe config set profiles.zosmf.properties.port 10443 --global-config
zowe config set profiles.global_base.properties.rejectUnauthorized false --global-config
```

Then store your login. It asks for your user ID, then your password (the password doesn't show as you type).
Both are saved in your OS keychain, not in a file.

```bash
zowe config secure --global-config
```

### Check it works

```bash
zowe zosmf check status
```

Success looks like:

```
The user Z12345 successfully connected to z/OSMF on 'S0W1.DAL-EBIS.IHOST.COM'.
```

### Optional: the server's connection test

The server reads its login from `server/.env`, not from your Zowe profile. Create it from the example, then fill in
your own user ID and mainframe password:

```bash
cd server && cp .env.example .env
```

Then:

```bash
cd server && npm run test:mainframe
```

Success prints `Connected (HTTP 200).`

`server/.env` is gitignored. Never commit it or paste it in chat or an issue.

### Connection gotchas

- **Certificate error:** Z Xplore uses a self-signed certificate. That's why `rejectUnauthorized` is set to `false`.
  Without it, the connection fails before it ever checks your login.
- **HTTP 401 / "Username or password are not valid or expired":** wrong user ID or password, or the password has
  expired. Make sure you're using the mainframe password, not your IBMid one. If it expired, reset it in the Z Xplore portal.
- **No angle brackets in `server/.env`:** write `MAINFRAME_USER=Z12345`, not `MAINFRAME_USER=<Z12345>`.
- **`zowe config secure` looks stuck:** it's waiting for you to type. Type into the same terminal and press Enter.

## 4. Submit the hello-world job

The job is in `server/jcl/hello.jcl`. It runs IEBGENER, a standard utility that copies the `HELLO, WORLD` line into
the job's output.

### Submit it

From the repo root:

```bash
zowe jobs submit local-file server/jcl/hello.jcl --view-all-spool-content
```

This submits the job, waits for it to finish, and prints every output file. Look for:

- `$HASP395 HELLO ENDED - RC=0000` in `JESMSGLG`: the job finished with return code 0.
- `HELLO, WORLD` in `SYSUT2`: the job's actual output.

### Check its status and return code

Every submit gets a new job ID, shown at the top of the job log (e.g. `JOB03372`). Use your own:

```bash
zowe jobs view job-status-by-jobid JOB03372
```

```
jobid:   JOB03372
retcode: CC 0000
jobname: HELLO
status:  OUTPUT
```

### Job lifecycle

A job moves **INPUT** (queued) → **ACTIVE** (running) → **OUTPUT** (finished, output on the spool).

To try to catch the earlier states, submit without waiting and check the status right away:

```bash
zowe jobs submit local-file server/jcl/hello.jcl
zowe jobs view job-status-by-jobid <the job ID it printed>
```

Hello-world finishes in under a second, so you'll usually only see `OUTPUT`. That's normal.

### Reading the return code

| `retcode` | Meaning |
|---|---|
| `CC 0000` | Success |
| `CC 0004` | Finished with a warning |
| `CC 0008` or higher | Failed |
| `JCL ERROR` | The JCL itself is wrong; the job never ran |
| `ABEND ...` | The program crashed |

### Submit gotchas

- **`JCL ERROR`:** usually a typo or a column problem. Every `//` line starts in column 1 and stays under 72
  characters. The `JESMSGLG` and `JESYSMSG` output files say which line is wrong.
- **`Zero jobs were returned`:** the job ID doesn't exist. Use the ID from your own submit.
- **`NOTIFY=&amp;SYSUID` in `JESJCL`:** that's just how the Zowe CLI displays `&`. The JCL is fine; the next line shows
  it was replaced with your user ID.
- **`IEB352I WARNING` in `SYSPRINT`:** harmless. The job still ends with `CC 0000`.
- **No job class:** the JCL doesn't set one, and Z Xplore runs it in class A.

## 5. Run the server

With `server/.env` filled in:

```bash
cd server && npm run dev
```

The server listens on port 4000 and talks to z/OSMF through the Zowe SDK.

| Endpoint | What it does |
|---|---|
| `POST /api/jobs` | Submits the JCL in the JSON body's `jcl` field |
| `GET /api/jobs` | Lists your jobs; can filter by `owner`, `name` and `status` |
| `GET /api/stream` | Sends live job updates, checking the mainframe every 1.5 seconds by default (`JOB_POLL_MS`) |
| `GET /api/jobs/:id` | Returns the job's status, and its return code once it reaches `OUTPUT` |
| `GET /api/jobs/:id/files` | Lists the job's spool files once it reaches `OUTPUT` |
| `GET /api/jobs/:id/files/:fileId` | Returns one spool file's content |
| `DELETE /api/jobs/:id` | Cancels a queued or running job and keeps its output; returns 409 if it has already finished |

`:id` can be the JES ID (`JOB02657`) or the full ID the API returns (`HELLO-JOB02657`).

Data is kept in a SQLite file, `server/spoolify.db`, with nothing to set up. To use Postgres instead, or to move an
existing install to it, see [database.md](database.md).

Job history keeps the newest 500 rows per server and archives older ones. To change that, set `HISTORY_MAX_ROWS`
or `HISTORY_MAX_AGE_DAYS` in `server/.env`; see "Retention policy" in [api.md](api.md).

Environment credentials (organizations and environments, [environments.md](environments.md)) are encrypted with
`SPOOLIFY_SECRET_KEY`. Set it in `server/.env` to 64 hex characters before the first start:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

With the key set, the first start copies the mainframe in `server/.env` into the `default` environment (ID
`env_default`) of the `Default` organization. Since SPOOL-40, jobs, schedules and chains run only through
registered environments, so **the real server needs this key to submit or read jobs**. Without it, the server
starts and history, schedules and chains are readable, but job routes return `500` ("environment env_default is not
registered"). Add the key and restart to fix that. Keep the key: if you lose it, every environment's credentials
have to be entered again. The mock server doesn't need it.

## 6. Or run it in containers

With Docker installed, this runs the mock server and the web app with nothing else to set up. Open
http://localhost:8080 and log in with any username and password:

```bash
docker compose up --build
```

[deploy.md](deploy.md) covers running the real server this way and deploying it.
