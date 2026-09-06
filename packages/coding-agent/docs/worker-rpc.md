# Fixed read-only worker RPC

`flere --worker-rpc` is an explicit execution profile. Ordinary `--mode rpc`
retains its interactive commands and extension UI behavior for consumers such as
Autarch.

The worker requires all five options:

```sh
flere --worker-rpc --provider PROVIDER --model MODEL \
  --profile-dir /absolute/reviewed-profile \
  --session-id UUID --session-dir /absolute/fresh-session
```

The current directory is the admitted canonical root. The profile contains an
explicit `models.json` model and a literal API key in `auth.json`; environment
and shell substitutions and OAuth refresh are unavailable in this profile.
Profile and session storage must be outside the readable root. The session
directory must not already exist. No ambient extensions, skills, templates,
themes, project instructions, settings, or packages are loaded. Automatic
compaction and provider/session retries are disabled.

The only model tools are `read`, `grep`, `find`, and `ls`. Each resolves paths
against the canonical root and rejects traversal, escaping symlinks, and known
credential/session directories and files. Reads revalidate the opened file;
recursive search does not follow symlinks. This is application-level enforcement,
not an OS sandbox, and cannot prevent an unrelated local process from changing
the filesystem. Only reviewed worker code should be admitted.

The command surface permits state, entries, messages, statistics, last answer,
empty command discovery, abort, and exactly one prompt. Disabling retries and
compaction can be acknowledged; enabling them, replacing the model/session,
steering, shell execution, or extension interaction is rejected.

Before submitting a prompt, the host verifies `get_state` reports the expected
session, provider/model, executable hash, profile hash, roots, and fixed policy.
The host must correlate command acknowledgements and retain the native session.
`agent_settled` and output text are notifications, not proof of success. Clavain's
supervisor writes a terminal receipt only after checking the actual native user
and final assistant entries, persisted transcript, usage totals, and clean
shutdown. That receipt describes execution; independent acceptance is separate.
