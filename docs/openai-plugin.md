---
name: openai-plugin
description: Milton's package for OpenAI's Plugin Directory (ChatGPT and Codex): its three files, how the ZIP is built, and what stays in OpenAI's portal
type: reference
covers:
  - plugins/openai/**
---

# OpenAI plugin

Milton's listing in OpenAI's Plugin Directory, for ChatGPT and Codex, is an Agent Plugins
1.0.0 package in `plugins/openai/`. Version 1.0.0 was uploaded from these files and
submitted for review on 2026-12-09, with Peter's go; its review and publication status
are in OpenAI's portal, under the Zone of Danger organization.

## The package

- `plugin.json`: the name, version and description, the listing's text (short and long
  description, category, capabilities, starter prompts, brand colours, site, support,
  privacy and terms links), the review test cases (five positive, three negative) and the
  release notes. Its wording follows [positioning](positioning.md).
- `mcp.json`: the one MCP server, `https://mcp.meetmilton.com/mcp`, and how OpenAI's
  clients sign in: OAuth at the [auth service](accounts.md#the-auth-service), a client
  from dynamic registration, and the scopes `milton:read` and `milton:write`.
- `assets/icon.png`: the icon, the same bytes as `design/milton-icon-1024.png`.

The positive test cases run against [the reviewer account](deploy/e2e.md#the-reviewer-account).
The third saves a memo and the fifth forgets it, in the same chat, so a full run leaves
that account's memos as they were.

## Building the ZIP

From `plugins/openai/`, with the three files at the archive's root:

```sh
zip -q -X -r milton-openai-plugin.zip plugin.json mcp.json assets/icon.png
```

Upload it in the portal with "Upload new version", after raising `version` in
`plugin.json`. The archive is not tracked. Submitting a version for review needs Peter's
go: it is made in his name and asks him to confirm OpenAI's terms.

## Kept in the portal, not in the package

- Domain verification: OpenAI checks a token Milton serves
  ([hosting](hosting.md#every-http-request)).
- The review information: the countries, the reviewer account's sign-in, and the link to
  the walkthrough video. The sign-in is never written in this repository.
