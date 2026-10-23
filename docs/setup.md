# Setup notes

## Everyone, this should be done:

- Install Git, Node.js (current LTS), and VS Code (or your preferred editor).
- Make a GitHub account if you don't have one, and send the project lead your username.
- Make a free IBM Z Xplore account and start the Fundamentals challenges.

## Local repo setup (once the repo exists on GitHub)

```bash
git clone https://github.com/sharibmasum/Spoolify.git
cd Spoolify/server && npm install
cd ../web && npm install
```

The project lead sends the mainframe login privately. It goes in `server/.env` only — never in chat,
an issue, or a commit.

## Mainframe / Zowe CLI (mainframe-server team, week 1)

1. Confirm which mainframe we're using and that z/OSMF is enabled (open question).
2. Install the Zowe CLI: `npm install -g @zowe/cli`
3. Create a Zowe profile pointing at the mainframe's z/OSMF host/port.
4. Submit a hello-world JCL job by hand: `zowe jobs submit local-file <path-to-jcl> --view-all-spool-content`
5. Confirm you can see status (INPUT → ACTIVE → OUTPUT) and read the output/return code.
6. Write down what worked (and any gotchas) here, so the rest of the team can reproduce it.
