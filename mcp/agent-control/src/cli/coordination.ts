import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { callCoordination } from "../coordination-client.js";
import { collect } from "./shared.js";

function message(options: { message?: string; file?: string }) {
  if ((options.message === undefined) === (options.file === undefined)) throw new Error("Specify --message or --file. Use --file - for stdin.");
  return options.file === undefined ? options.message : readFileSync(options.file === "-" ? 0 : options.file, "utf8");
}

function assignment(command: Command) {
  return command.requiredOption("--request-key <key>", "Stable request key shared by all retries and observers.")
    .option("--message <text>", "Text to send.").option("--file <path>", "Read text from a file, or - for stdin.");
}

export function registerCoordinationCommands(program: Command, output: (value: unknown) => void) {
  const call = async (name: string, args: Record<string, unknown>) => output(await callCoordination(name, args));
  const conversations = program.command("conversation").description("Find, read and continue existing conversations across offices.");
  conversations.command("list")
    .option("--query <words>", "Search titles, IDs, offices, accounts and projects.")
    .option("--company <name-or-id>").option("--department <name-or-id>").option("--project <label-or-id>")
    .option("--account <label-or-id>").option("--harness <name>")
    .option("--history", "Include older and withdrawn conversations. Filtered searches include them by default.")
    .option("--limit <number>", "Page size, up to 100.", Number).option("--offset <number>", "Result offset.", Number)
    .action(options => call("conversation_list", options));
  conversations.command("read").requiredOption("--id <conversation-id>").option("--limit <number>", "Up to 40 messages.", Number)
    .option("--check-delivery", "Check the owning client's reply route without sending.")
    .action(options => call("conversation_read", { conversation_id: options.id, limit: options.limit, check_delivery: options.checkDelivery }));
  for (const action of ["send", "prepare"]) {
    const description = action === "send" ? "Send using the verified original connection." :
      "Reserve a one-time handoff to the local Codex Desktop host. Does not send.";
    assignment(conversations.command(action).description(description).requiredOption("--id <conversation-id>"))
      .action(options => call("conversation_" + action, { conversation_id: options.id, request_key: options.requestKey, message: message(options) }));
  }
  conversations.command("wait").requiredOption("--request-key <key>")
    .option("--timeout-ms <number>", "0 for a receipt check, up to 300000.", Number)
    .action(options => call("conversation_wait", { request_key: options.requestKey, timeout_ms: options.timeoutMs }));

  const office = program.command("office").description("Coordinate saved departments through the local Machiya service.");
  office.command("list").action(() => call("office_company_list", {}));
  assignment(office.command("assign").requiredOption("--company <id>").requiredOption("--department <id>")
    .requiredOption("--revision <number>", "Company revision from office list.", Number)
    .option("--mode <auto|team>").option("--sandbox <read_only|workspace>")
    .option("--context <continue|fresh>", "Reuse saved sessions unless a new context is explicitly requested.")
    .option("--member <id>", "Selected member. Repeat to select more.", collect))
    .action(options => call("office_assign", { company_id: options.company, department_id: options.department, revision: options.revision,
      request_key: options.requestKey, prompt: message(options), mode: options.mode, sandbox: options.sandbox,
      context: options.context, member_ids: options.member }));
  office.command("result").requiredOption("--company <id>").requiredOption("--job <id>")
    .action(options => call("office_result", { company_id: options.company, job_id: options.job }));
}
