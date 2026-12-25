# Job chains

A chain runs an ordered list of 1 to 20 JCL steps. Each step must contain a
valid JOB statement. `POST /api/chains` returns `202 Accepted` while the
chain runs in the background. Poll `GET /api/chains/:id` for progress.

## Step states

| State | Meaning |
| --- | --- |
| `pending` | Waiting for the preceding steps to pass. |
| `running` | The server is submitting the step or waiting for its job to reach `OUTPUT`. |
| `succeeded` | The job reached `OUTPUT` with a condition code from `CC 0000` through `CC 0004`, inclusive. |
| `failed` | The job ended with a non-passing result, or the runner could not submit or follow it to completion. |
| `skipped` | The step will not be submitted because the chain failed or was canceled. |

The runner submits the next step only after the current step succeeds.
A condition code above `CC 0004`, `JCL ERROR`, an `ABEND`, `CANCELED`, or a
missing return code fails the step and skips the remaining steps.

After submission, the runner waits up to 30 minutes for the job to reach
`OUTPUT`. A job lookup that returns `401` or `404` fails the step without
retrying. The real server polls using `JOB_POLL_MS` (default 1,500 ms),
the same setting used by the job stream. The mock polls every second.

## Chain status and cancellation

A chain starts as `running`. It becomes `succeeded` when all steps pass,
or `failed` when a step fails. `POST /api/chains/:id/cancel` marks a running
chain `canceled` and skips pending steps. An already-submitted job keeps
running, and its step can still update when the job finishes. Cancel the
job separately with `DELETE /api/jobs/:id` if it needs to stop too.

## Storage and restart behavior

Chains are stored in the database ([database.md](database.md)) alongside job history. Each server reads only
its own chains. Steps use the same submission path as `POST /api/jobs`.
Each submitted job is recorded in history with the chain ID and the
step's zero-based position.

On startup, each server marks its chains that were still `running` as
`failed`. It marks any `running` step as `failed` and any `pending` step
as `skipped`. The chain does not resume. A job already submitted to the
mainframe can keep running independently.

## Environments

Every chain belongs to one environment (SPOOL-40, see
[environments.md](environments.md)): the one `POST /api/chains` was scoped to.
Every step is submitted to that environment and its job followed there, so a
chain never runs in another environment. Listing, reading, cancelling and the
chain's history only see the request's environment; a chain from another
environment is `404`.

## Login and ownership

The real server requires a Spoolify session and the `operator` role in the
environment's organization to start or cancel a chain.
The user who starts it becomes the owner of the chain and all its jobs.
The mock allows either action without a session. Its chains have
`owner: null`, and their jobs use the mock's default job owner.
Reading chains and their job history is open on both servers.

See the [chain API reference](api.md#job-chains) for the response shape and
endpoint details.