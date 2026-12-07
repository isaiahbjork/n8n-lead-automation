# The same flow in Zapier and in Make

The n8n workflow is five stages: capture, validate, qualify with Claude, route and act, log and confirm. Below is each
step with the matching Zapier step and Make module, plus the places where the three tools differ enough to change the
design. Use it to quote Zapier or Make versions of this job.

## Step map

| # | n8n node | Zapier | Make (Integromat) |
|---|---|---|---|
| 1 | **Webhook** `POST /ridgeline-lead`, responds via Respond to Webhook | **Webhooks by Zapier → Catch Hook** (or the form tool's own trigger: Typeform, Jotform, Webflow, WPForms, Gravity Forms) | **Webhooks → Custom webhook** |
| 2 | **Code: Validate & normalize** | **Code by Zapier (JavaScript)** with the same code, or **Formatter** steps (Phone Number → E.164, Text → Title Case, Text → Trim) | **Tools → Set multiple variables** with `trim()`, `capitalize()`, `replace()`; or a **Code** module (Make code apps / JS on Enterprise) |
| 3 | **IF: Valid lead?** → **Respond 422** | **Filter by Zapier** (only continue if `valid` is true), or **Paths** if invalid leads need their own handling | **Router** with a filter on each route; **Webhook response** module with status 422 on the invalid route |
| 4 | **Code: Build Claude prompt** + **HTTP Request** to `POST /v1/messages` with tool use | **Anthropic (Claude) → Send Message** for plain text; for forced JSON use **Webhooks by Zapier → Custom Request** with the same body (`tools` + `tool_choice`) | **Anthropic Claude → Create a Prompt** for plain text; **HTTP → Make a request** with the same JSON body for tool use |
| 5 | Node setting **Retry on fail** (3 tries, 2 s) | Zapier auto-replays failed steps on paid plans; no per-step retry count | Module **error handler → Retry** (or **Break** with automatic completion: N attempts, interval) |
| 6 | **Error output → Code: Fallback rule triage** | **Paths** after a step set to "continue on error" is not available; usual pattern is a second Zap on **Zapier Manager → New Zap Error**, or making the AI step optional and checking for an empty result with a Filter | **Error handler route → Resume** with fallback values, so the scenario continues with rule-based output |
| 7 | **Code: Read AI verdict** (parse the `tool_use` block) | **Code by Zapier**, or **Formatter → Utilities → Line-item / JSON** to pull fields | **JSON → Parse JSON** with a data structure matching the tool schema |
| 8 | **Switch: Route by urgency** | **Paths by Zapier**: Path A urgency = emergency, Path B otherwise | **Router** with two filtered routes, second route set as fallback |
| 9 | **HTTP → Slack incoming webhook** (owner alert, Block Kit) | **Slack → Send Channel Message** (Block Kit supported) | **Slack → Create a Message** |
| 10 | **HTTP → Twilio Messages** ×2 (on-call tech, customer) | **Twilio → Send SMS** ×2 | **Twilio → Create a Message** ×2 |
| 11 | **HTTP → Google Sheets values.append** | **Google Sheets → Create Spreadsheet Row** | **Google Sheets → Add a Row** |
| 12 | **Send Email (SMTP)**, branded HTML | **Gmail / Microsoft Outlook → Send Email**, or **Email by Zapier** (no custom From) | **Email → Send an email** (SMTP connection) or **Gmail → Send an email** |
| 13 | **Code: Summarize run** + **HTTP → run log** | **Storage by Zapier** or a **Google Sheets** "Runs" tab; elapsed time from `zap_meta_human_now` minus the trigger timestamp | **Data store → Add/replace a record**, or a Sheets row |
| 14 | **Respond to Webhook** 200 with the confirmation JSON | Catch Hook can't return a custom body; the form shows its own thank-you page. For a real response use **Zapier Interfaces** or a small serverless function in front | **Webhooks → Webhook response** with status 200 and the JSON body |
| 15 | **Error workflow** (Error Trigger → Slack) | **Zapier Manager → New Zap Error** trigger in a separate Zap → Slack | Scenario **error notifications** in settings, or an error handler route on each module → Slack |

## Where the tools differ

**Synchronous reply to the form.** n8n and Make can hold the HTTP request open and answer it with the result
(Respond to Webhook / Webhook response), so the visitor sees "our on-call tech has been paged". Zapier's Catch Hook
always answers immediately with a generic success, so the confirmation has to come from the form tool itself.

**Forcing JSON from the AI.** All three have a native Claude step, but tool use (the `tools` + `tool_choice` body that
guarantees the urgency / service / value / reply fields) needs a raw HTTP step in each. That is one Custom Request in
Zapier and one HTTP module in Make, with the same body as `Build Claude prompt` in the n8n file.

**Error branch.** n8n routes a failed node to its own output, so the fallback is part of the same run. Make does the same
with an error-handler route and Resume. Zapier has no per-step error branch; the closest is a separate error Zap, which
alerts but does not finish the original lead, so the AI step should be wrapped so it returns empty instead of failing.

**Cost at volume.** n8n self-hosted bills nothing per run. Zapier counts each action as a task: this flow is about 6
tasks per lead (filter and paths are free), so 500 leads a month is about 3,000 tasks. Make counts each module as an
operation: about 8 per lead, so about 4,000 operations for 500 leads.

**Code.** The validation and parsing are plain JavaScript and paste into Code by Zapier unchanged (inputs come in as
`inputData`, output via `output = {...}`). In Make the same logic is usually built from built-in functions in a Set
variables module, since custom code is a higher-tier feature.

## Build order for a Zapier or Make version

1. Trigger from the client's form tool, with one real test submission.
2. Validation and the AI request, checked against the five leads in `samples/leads.json`.
3. Router with the two lanes; Slack, SMS, Sheets and email with the client's real accounts.
4. Retries, the error route, and the run log.
5. Run all five samples plus `samples/invalid-lead.json`, then switch the form to live.
