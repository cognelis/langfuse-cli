import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  assertOperationCallable,
  assertPaginationUsage,
  callAllPages,
  extractPaginationFlags,
  operationByCommand,
  parseOperationInput,
  run,
  runApi,
  schemaOutput,
  writeResult,
} from "./cli";
import { createApiClient, prepareRequest } from "./client";
import { Config, fallbackCredentialPath } from "./config";
import { fileStore } from "./credentials";
import { CliError } from "./errors";
import { compileApiContract } from "./contracts/compiler";
import {
  autoContractVersion,
  loadContractCatalog,
  setEmbeddedContracts,
} from "./contracts/loader";
import type { ApiOperation } from "./contracts/types";

async function captureOutput(
  fn: () => Promise<void>,
): Promise<{ stdout: string; stderr: string }> {
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  process.stdout.write = ((chunk: any) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: any) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  try {
    await fn();
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }

  return {
    stdout: stdoutChunks.join(""),
    stderr: stderrChunks.join(""),
  };
}

/**
 * The built contracts, injected the way completion.test.ts does: they live in
 * dist/, so tests that need one are skipped until `bun run build` has run.
 */
const contractsLoaded = await (async () => {
  const directory = resolve(import.meta.dirname, "../dist/contracts");
  try {
    const embedded: Record<string, string> = {};
    for (const entry of await readdir(directory)) {
      if (!entry.endsWith(".json")) continue;
      embedded[basename(entry, ".json")] = await readFile(join(directory, entry), "utf8");
    }
    if (!embedded.catalog) return false;
    setEmbeddedContracts(embedded);
    return true;
  } catch {
    return false;
  }
})();

/**
 * Runs the CLI against a scratch config with the file credential store and no
 * LANGFUSE_API_VERSION, so the developer's own profiles and keyring stay out.
 */
async function scratchCli(
  fn: (cli: (...args: string[]) => Promise<{ stdout: string; stderr: string }>) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "langfuse-cli-scratch-"));
  const originalStore = process.env.LANGFUSE_CREDENTIAL_STORE;
  const originalVersion = process.env.LANGFUSE_API_VERSION;
  const originalExitCode = process.exitCode;
  process.env.LANGFUSE_CREDENTIAL_STORE = "file";
  delete process.env.LANGFUSE_API_VERSION;
  process.exitCode = undefined;
  try {
    await fn((...args) =>
      captureOutput(() =>
        run(["node", "langfuse-cli", ...(args.includes("--config-file") ? [] : ["--config-file", join(directory, "config.json")]), ...args]),
      ),
    );
  } finally {
    if (originalStore === undefined) delete process.env.LANGFUSE_CREDENTIAL_STORE;
    else process.env.LANGFUSE_CREDENTIAL_STORE = originalStore;
    if (originalVersion === undefined) delete process.env.LANGFUSE_API_VERSION;
    else process.env.LANGFUSE_API_VERSION = originalVersion;
    process.exitCode = originalExitCode ?? 0;
    await rm(directory, { recursive: true, force: true });
  }
}

/** Runs `fn` as if stdout were a terminal `columns` wide, or not a terminal. */
async function withTerminal<T>(
  columns: number | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const original = { isTTY: process.stdout.isTTY, columns: process.stdout.columns };
  Object.assign(process.stdout, { isTTY: columns !== undefined, columns });
  try {
    return await fn();
  } finally {
    Object.assign(process.stdout, original);
  }
}

describe("langfuse-cli get-skill", () => {
  test("reports that skills install replaced it", async () => {
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      const output = await captureOutput(() =>
        run(["node", "langfuse-cli", "get-skill"]),
      );

      expect(output.stdout).toBe("");
      expect(output.stderr).toContain("langfuse-cli skills install");
      expect(output.stderr).toContain("references/*.md");
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = originalExitCode ?? 0;
    }
  });
});

describe("removed flags", () => {
  test("--secret-key fails with the secure replacement", async () => {
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      const output = await captureOutput(() =>
        run(["node", "langfuse-cli", "--secret-key", "sk-lf-x", "api", "help"]),
      );

      expect(output.stderr).toContain("shell history");
      expect(output.stderr).toContain("auth login");
      expect(output.stderr).not.toContain("sk-lf-x");
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = originalExitCode ?? 0;
    }
  });

  test("--output selects a format and rejects anything else", async () => {
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      // It used to name a file; that role moved to --out-file, and --output now
      // chooses the format the way signoz-cli does.
      const output = await captureOutput(() =>
        run(["node", "langfuse-cli", "--output", "x.json", "api", "help"]),
      );

      expect(output.stderr).toContain("Unknown --output value");
      expect(output.stderr).toContain("auto, table, text, json or raw");
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = originalExitCode ?? 0;
    }
  });
});

describe("operation input parsing", () => {
  const promptGet: ApiOperation = {
    key: "GET /api/public/v2/prompts/{promptName}",
    operationId: "prompts_get",
    method: "GET",
    path: "/api/public/v2/prompts/{promptName}",
    auth: { required: false, schemes: [] },
    command: {
      resource: "prompts",
      action: "get",
    },
    pathParameterOrder: ["promptName"],
    parameters: [
      {
        location: "path",
        name: "promptName",
        cliName: "prompt-name",
        required: true,
        style: "simple",
        explode: false,
        kind: "string",
      },
      {
        location: "query",
        name: "resolve",
        cliName: "resolve",
        required: false,
        style: "form",
        explode: true,
        kind: "boolean",
      },
    ],
  };

  test("does not consume a positional after a bare boolean flag", async () => {
    const input = await parseOperationInput(promptGet, [
      "--resolve",
      "my-prompt-name",
    ]);

    expect(input.path.promptName).toBe("my-prompt-name");
    expect(input.query.resolve).toBe(true);
  });

  test("does not consume a positional after a negated boolean flag", async () => {
    const input = await parseOperationInput(promptGet, [
      "--no-resolve",
      "my-prompt-name",
    ]);

    expect(input.path.promptName).toBe("my-prompt-name");
    expect(input.query.resolve).toBe(false);
  });

  test("accepts an explicit inline boolean before a positional", async () => {
    const input = await parseOperationInput(promptGet, [
      "--resolve=false",
      "my-prompt-name",
    ]);

    expect(input.path.promptName).toBe("my-prompt-name");
    expect(input.query.resolve).toBe(false);
  });

  test("resolves contract-declared parameter flag aliases", async () => {
    const operation: ApiOperation = {
      ...promptGet,
      parameters: [
        ...promptGet.parameters,
        {
          location: "query",
          name: "version",
          cliName: "version",
          cliAliases: ["prompt-version"],
          required: false,
          style: "form",
          explode: true,
          kind: "number",
        },
      ],
    };
    const input = await parseOperationInput(operation, [
      "my-prompt-name",
      "--prompt-version",
      "2",
    ]);

    expect(input.query.version).toBe(2);

    // Missing-value errors must name the flag the user actually typed,
    // not the canonical cliName the alias resolves to.
    await expect(
      parseOperationInput(operation, ["my-prompt-name", "--prompt-version"]),
    ).rejects.toThrow("--prompt-version requires a value");
  });

  test("preserves the item type of array request-body flags", async () => {
    const contract = compileApiContract(
      { version: "test", ref: "test", sha256: "test" },
      `openapi: 3.0.3
info:
  title: Test
  version: test
paths:
  /models:
    put:
      operationId: models_put
      tags: [Models]
      deprecated: true
      security: []
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                customModels:
                  type: array
                  items:
                    type: string
      responses:
        "200":
          description: OK
`,
    );
    const operation = contract.operations[0];
    const field = operation.requestBody?.fields.find(
      (candidate) => candidate.name === "customModels",
    );

    expect(operation.deprecated).toBe(true);
    expect(field?.itemKind).toBe("string");
    expect(field?.cliName).toBe("custom-models");
    expect(
      await parseOperationInput(operation, ["--custom-models", "123"]),
    ).toMatchObject({ body: { customModels: ["123"] } });
  });

  test("rejects deprecated operations with replacement guidance", () => {
    const operation: ApiOperation = {
      ...promptGet,
      deprecated: true,
      description: "**Deprecated.** Use `GET /api/public/v3/prompts` instead.",
    };

    expect(() => assertOperationCallable(operation, "4.10.0")).toThrow(
      'Cannot call deprecated API operation "prompts get"',
    );
    expect(() => assertOperationCallable(operation, "4.10.0")).toThrow(
      "Use `GET /api/public/v3/prompts` instead.",
    );

    const schema = schemaOutput({
      schemaVersion: 1,
      apiVersion: "4.10.0",
      sourceSha256: "test",
      operations: [operation],
    });
    expect(schema.resources[0].actions[0].deprecated).toBe(true);
  });

  test("tells self-hosted v3 users how to reach a deprecated operation", () => {
    const operation: ApiOperation = { ...promptGet, deprecated: true };

    expect(() => assertOperationCallable(operation, "4.16.0", "selfhosted")).toThrow(
      'Self-hosted v3 servers still serve this endpoint: rerun with --api-version auto, or save it with "langfuse-cli profile update selfhosted --api-version auto"',
    );
    expect(() => assertOperationCallable(operation, "4.16.0")).toThrow(
      "langfuse-cli profile update <profile> --api-version auto",
    );
  });

  test("reports a separate value after a boolean flag as flag misuse", async () => {
    const observationsList: ApiOperation = {
      ...promptGet,
      operationId: "observations_getMany",
      path: "/api/public/v2/observations",
      command: { resource: "observations", action: "list" },
      pathParameterOrder: [],
      parameters: [
        {
          location: "query",
          name: "isRootObservation",
          cliName: "is-root-observation",
          required: false,
          style: "form",
          explode: true,
          kind: "boolean",
        },
      ],
    };

    await expect(
      parseOperationInput(observationsList, ["--is-root-observation", "true"]),
    ).rejects.toThrow(
      "--is-root-observation is a boolean flag: use --is-root-observation or --is-root-observation=true",
    );
    await expect(
      parseOperationInput(observationsList, ["--is-root-observation", "false"]),
    ).rejects.toThrow(
      "--is-root-observation is a boolean flag: use --no-is-root-observation or --is-root-observation=false",
    );
    // Any surplus word after the flag is its misplaced value, not a path argument.
    await expect(
      parseOperationInput(observationsList, ["--is-root-observation", "yes"]),
    ).rejects.toThrow("--is-root-observation is a boolean flag");
    await expect(
      parseOperationInput(promptGet, ["my-prompt", "--resolve", "extra"]),
    ).rejects.toThrow("--resolve is a boolean flag");
    // true/false is never read as a path argument, even where one is expected.
    await expect(parseOperationInput(promptGet, ["--resolve", "false"])).rejects.toThrow(
      "--resolve is a boolean flag",
    );
  });

  test("rejects nested body flags without consuming a positional", async () => {
    const operation: ApiOperation = {
      ...promptGet,
      key: "PATCH /api/public/widgets/{widgetId}",
      operationId: "widgets_update",
      method: "PATCH",
      path: "/api/public/widgets/{widgetId}",
      command: {
        resource: "widgets",
        action: "update",
      },
      pathParameterOrder: ["widgetId"],
      parameters: [
        {
          location: "path",
          name: "widgetId",
          cliName: "widget-id",
          required: true,
          style: "simple",
          explode: false,
          kind: "string",
        },
      ],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: true,
        fields: [
          {
            name: "chartConfig",
            cliName: "chart-config",
            required: false,
            kind: "object",
          },
        ],
      },
    };

    await expect(
      parseOperationInput(operation, [
        "--chart-config.show_value_labels",
        "widget-123",
      ]),
    ).rejects.toThrow(
      "Nested body option --chart-config.show_value_labels is unsupported; pass --chart-config with a JSON object or use --body-json",
    );

    expect(
      await parseOperationInput(operation, [
        "widget-123",
        "--chart-config",
        '{"show_value_labels":true}',
      ]),
    ).toMatchObject({
      path: { widgetId: "widget-123" },
      body: { chartConfig: { show_value_labels: true } },
    });
  });

  test("preserves an explicit null complete body", async () => {
    const operation: ApiOperation = {
      ...promptGet,
      key: "POST /api/public/widgets",
      operationId: "widgets_create",
      method: "POST",
      path: "/api/public/widgets",
      command: {
        resource: "widgets",
        action: "create",
      },
      pathParameterOrder: [],
      parameters: [],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: false,
        fields: [],
      },
    };

    expect(await parseOperationInput(operation, ["--body-json", "null"])).toEqual({
      path: {},
      query: {},
      headers: {},
      cookies: {},
      body: null,
    });
  });

  test("rejects repeated scalar body flags and appends arrays", async () => {
    const operation: ApiOperation = {
      ...promptGet,
      key: "POST /api/public/widgets",
      operationId: "widgets_create",
      method: "POST",
      path: "/api/public/widgets",
      command: { resource: "widgets", action: "create" },
      pathParameterOrder: [],
      parameters: [],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: true,
        fields: [
          { name: "content", cliName: "content", required: true, kind: "string" },
          {
            name: "tags",
            cliName: "tags",
            required: false,
            kind: "array",
            itemKind: "string",
          },
        ],
      },
    };

    await expect(parseOperationInput(operation, ["--content", "first", "--content", "second"])).rejects.toThrow("more than once");
    expect(
      await parseOperationInput(operation, [
        "--content",
        "second",
        "--tags",
        "one",
        "--tags",
        "two",
      ]),
    ).toMatchObject({
      body: { content: "second", tags: ["one", "two"] },
    });
  });

  test("body-channel usage errors include a shape hint", async () => {
    const operation: ApiOperation = {
      ...promptGet,
      key: "POST /api/public/v2/prompts",
      operationId: "prompts_create",
      method: "POST",
      path: "/api/public/v2/prompts",
      command: { resource: "prompts", action: "create" },
      pathParameterOrder: [],
      parameters: [],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: false,
        union: true,
        fields: [
          { name: "name", cliName: "name", required: true, kind: "string" },
          {
            name: "prompt",
            cliName: "prompt",
            required: true,
            kind: "array",
            itemKind: "object",
          },
          {
            name: "type",
            cliName: "type",
            required: true,
            kind: "string",
            enum: ["chat", "text"],
          },
          {
            name: "labels",
            cliName: "labels",
            required: false,
            kind: "array",
            itemKind: "string",
          },
        ],
      },
    };
    const hint = `--body-json '{"name":"…","prompt":[…],"type":"chat|text"}'`;
    try {
      await parseOperationInput(operation, ["--type", "text"]);
      throw new Error("expected a usage error");
    } catch (error) {
      expect((error as Error).message).toContain(
        "requires --body-json or --body-file",
      );
      expect((error as Error).message).toContain(hint);
      expect((error as Error).message).toContain("union body");
    }
    try {
      await parseOperationInput(operation, []);
      throw new Error("expected a usage error");
    } catch (error) {
      expect((error as Error).message).toContain("requires a request body");
      expect((error as Error).message).toContain(hint);
    }
  });

  test("discriminated unions parse field flags against the selected variant", async () => {
    const nameField = { name: "name", cliName: "name", required: true, kind: "string" as const };
    const typeField = (value: string) => ({
      name: "type",
      cliName: "type",
      required: true,
      kind: "string" as const,
      enum: [value],
    });
    const operation: ApiOperation = {
      ...promptGet,
      key: "POST /api/public/v2/prompts",
      operationId: "prompts_create",
      method: "POST",
      path: "/api/public/v2/prompts",
      command: { resource: "prompts", action: "create" },
      pathParameterOrder: [],
      parameters: [],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: false,
        union: true,
        discriminator: {
          field: "type",
          cliName: "type",
          variants: {
            text: [
              nameField,
              { name: "prompt", cliName: "prompt", required: true, kind: "string" },
              { name: "config", cliName: "config", required: false, kind: "any" },
              typeField("text"),
            ],
            chat: [
              nameField,
              {
                name: "prompt",
                cliName: "prompt",
                required: true,
                kind: "array",
                itemKind: "object",
              },
              typeField("chat"),
            ],
          },
        },
        fields: [nameField],
      },
    };

    // text variant: prompt stays a string
    expect(
      await parseOperationInput(operation, [
        "--type", "text", "--name", "hi", "--prompt", "lol",
      ]),
    ).toMatchObject({ body: { type: "text", name: "hi", prompt: "lol" } });

    // chat variant: whole JSON array sets the field
    expect(
      await parseOperationInput(operation, [
        "--type", "chat", "--name", "hi",
        "--prompt", '[{"role":"user","content":"hi"}]',
      ]),
    ).toMatchObject({
      body: { type: "chat", prompt: [{ role: "user", content: "hi" }] },
    });

    // chat variant: repeated flags append items
    expect(
      await parseOperationInput(operation, [
        "--type", "chat", "--name", "hi",
        "--prompt", '{"role":"system","content":"a"}',
        "--prompt", '{"role":"user","content":"b"}',
      ]),
    ).toMatchObject({
      body: {
        prompt: [
          { role: "system", content: "a" },
          { role: "user", content: "b" },
        ],
      },
    });

    // variant required fields are enforced
    await expect(
      parseOperationInput(operation, ["--type", "text", "--name", "hi"]),
    ).rejects.toThrow("Missing required body option(s): --prompt");

    // missing and invalid discriminators
    await expect(
      parseOperationInput(operation, ["--name", "hi"]),
    ).rejects.toThrow("field flags require --type (one of: text, chat)");
    await expect(
      parseOperationInput(operation, ["--type", "banana"]),
    ).rejects.toThrow('--type must be one of: text, chat (got "banana")');

    // the lossless channel bypasses variant parsing entirely
    expect(
      await parseOperationInput(operation, ["--body-json", '{"type":"text"}']),
    ).toMatchObject({ body: { type: "text" } });

    // "any" fields (unconstrained schemas like prompt config) keep
    // structured JSON values instead of stringifying them
    expect(
      await parseOperationInput(operation, [
        "--type", "text", "--name", "hi", "--prompt", "lol",
        "--config", '{"temperature":0}',
      ]),
    ).toMatchObject({ body: { config: { temperature: 0 } } });
    expect(
      await parseOperationInput(operation, [
        "--type", "text", "--name", "hi", "--prompt", "lol",
        "--config", "plain",
      ]),
    ).toMatchObject({ body: { config: "plain" } });

    // whole-array values are validated per item, like the repeated form
    await expect(
      parseOperationInput(operation, [
        "--type", "chat", "--name", "hi", "--prompt", "[1]",
      ]),
    ).rejects.toThrow("--prompt: array item 0 must be an object");

    // array values append to accumulated items in either order
    expect(
      await parseOperationInput(operation, [
        "--type", "chat", "--name", "hi",
        "--prompt", '{"role":"system","content":"a"}',
        "--prompt", '[{"role":"user","content":"b"}]',
      ]),
    ).toMatchObject({
      body: {
        prompt: [
          { role: "system", content: "a" },
          { role: "user", content: "b" },
        ],
      },
    });

    // discriminator flag plus the lossless channel is an explicit error,
    // not a contradictory fallthrough
    await expect(
      parseOperationInput(operation, ["--type", "text", "--body-json", '{"x":1}']),
    ).rejects.toThrow("Do not mix --body-json/--body-file with body field flags");
  });

  test("resolves tag and version command aliases", () => {
    const operation: ApiOperation = {
      ...promptGet,
      operationId: "scoresV3_getManyV3",
      path: "/api/public/v3/scores",
      command: {
        resource: "scores",
        action: "list",
        aliases: [
          { resource: "scores-v3", action: "list", source: "tag" },
        ],
      },
    };
    const contract = {
      schemaVersion: 1 as const,
      apiVersion: "4.10.0",
      sourceSha256: "test",
      operations: [operation],
    };

    expect(operationByCommand(contract, "scores-v3", "list")).toBe(operation);
  });
});

describe("API version reporting", () => {
  const catalog = {
    schemaVersion: 1 as const,
    latest: "4.10.0",
    versions: [
      { version: "3.150.0", sourceSha256: "old" },
      { version: "3.216.0", sourceSha256: "new" },
      { version: "4.10.0", sourceSha256: "latest" },
    ],
  };
  const config = {
    host: "http://localhost:3000",
    timeoutMs: 1_000,
    json: false,
    curl: false,
    showSecrets: false,
  };

  test("versions current prints the resolved major selection", async () => {
    const output = await captureOutput(() =>
      runApi({ ...config, apiVersion: "3" }, ["versions", "current"], catalog),
    );

    expect(output.stdout).toBe("3.216.0\n");
    expect(output.stderr).toBe("");
  });

  test("versions current resolves auto instead of echoing it", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (): Promise<Response> =>
      Response.json({ version: "3.216.1" })) as typeof fetch;
    try {
      const output = await captureOutput(() =>
        runApi(
          { ...config, apiVersion: "auto" },
          ["versions", "current"],
          catalog,
        ),
      );
      expect(output.stdout).toBe("3.216.0\n");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("versions current rejects invalid selectors", async () => {
    await expect(
      runApi(
        { ...config, apiVersion: "bogus" },
        ["versions", "current"],
        catalog,
      ),
    ).rejects.toThrow("Unknown API version bogus");
  });

  test("versions actions emit the envelope with --json and the payload with --raw", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (): Promise<Response> =>
      Response.json({ version: "3.216.1" })) as typeof fetch;
    const envelope = async (action: string, apiVersion?: string) =>
      JSON.parse(
        (
          await captureOutput(() =>
            runApi({ ...config, apiVersion, outputFlag: "json" }, ["versions", action], catalog),
          )
        ).stdout,
      );
    try {
      expect(await envelope("list")).toEqual({
        schemaVersion: "1",
        command: "api.versions.list",
        data: { versions: ["3.150.0", "3.216.0", "4.10.0"] },
        meta: { host: "http://localhost:3000" },
      });
      expect((await envelope("current")).data).toEqual({
        version: "4.10.0",
        requested: "latest",
      });
      expect((await envelope("current", "3")).data).toEqual({
        version: "3.216.0",
        requested: "3",
      });
      expect((await envelope("current", "auto")).data).toEqual({
        version: "3.216.0",
        requested: "auto",
        detected: "3.216.1",
      });
      const detected = await envelope("detect");
      expect(detected.command).toBe("api.versions.detect");
      expect(detected.data).toEqual({ detected: "3.216.1", version: "3.216.0" });

      const raw = await captureOutput(() =>
        runApi({ ...config, outputFlag: "raw" }, ["versions", "detect"], catalog),
      );
      expect(JSON.parse(raw.stdout)).toEqual({ detected: "3.216.1", version: "3.216.0" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("versions actions stay plain text when auto picks JSON for a pipe", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (): Promise<Response> =>
      Response.json({ version: "3.216.1" })) as typeof fetch;
    // A pipe without a format flag: outputMode is json, outputFlag is unset.
    const piped = { ...config, outputMode: "json" };
    try {
      const list = await captureOutput(() => runApi(piped, ["versions", "list"], catalog));
      expect(list.stdout).toBe("3.150.0\n3.216.0\n4.10.0\n");
      const detect = await captureOutput(() => runApi(piped, ["versions", "detect"], catalog));
      expect(detect.stdout).toBe("3.216.1 -> 3.216.0\n");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("pagination with --all", () => {
  const listOperation = (pagination: "page" | "cursor"): ApiOperation => ({
    key: "GET /api/public/widgets",
    operationId: "widgets_list",
    method: "GET",
    path: "/api/public/widgets",
    pagination,
    auth: { required: false, schemes: [] },
    command: { resource: "widgets", action: "list" },
    pathParameterOrder: [],
    parameters: [],
  });

  const stubClient = (responses: Array<Record<string, unknown>>) => {
    const calls: Record<string, unknown>[] = [];
    let index = 0;
    return {
      calls,
      call: async (_operation: ApiOperation, input: { query: Record<string, unknown> }) => {
        calls.push(structuredClone(input.query));
        const body = responses[Math.min(index++, responses.length - 1)];
        return { status: 200, headers: {}, body, ok: true } as const;
      },
    };
  };

  const timed = (suffix: string): ApiOperation => ({
    ...listOperation("cursor"),
    parameters: ["from", "to"].map(prefix => ({
      location: "query", name: prefix + suffix,
      cliName: prefix + suffix.replace(/[A-Z]/g, ch => "-" + ch.toLowerCase()),
      required: false, style: "form", explode: true, kind: "string",
    })),
  });

  test("uses the same anchored time range across cursor pages", async () => {
    const operation = timed("StartTime");
    const input = await parseOperationInput(operation, ["--since=30m", "--to-start-time", "2026-01-01T08:10:00+08:00"]);
    expect(input.query).toEqual({fromStartTime:"2025-12-31T23:40:00.000Z", toStartTime:"2026-01-01T08:10:00+08:00"});
    const client = stubClient([{data:[1],meta:{cursor:"more"}}, {data:[2],meta:{}}]);
    await callAllPages(client,operation,input);
    expect(client.calls[1]).toEqual({...client.calls[0],cursor:"more"});
  });

  test("resolves relative windows only for compatible operations", async () => {
    for (const suffix of ["Timestamp", "UpdatedAt"]) {
      const {query} = await parseOperationInput(timed(suffix), ["--since","2d"]);
      expect(Date.parse(String(query["to"+suffix])) - Date.parse(String(query["from"+suffix]))).toBe(172800000);
    }
    for (const extra of [["--since","0h"],["--since","1y"],["--since","99999999999999999m"],
      ["--since","1h","--since","1h"],["--from-timestamp","x","--since","1h"],
      ["--since","1h","--to-timestamp","2026-02-30T00:00:00Z"],["--no-since","1h"]]) {
      await expect(parseOperationInput(timed("Timestamp"),extra)).rejects.toThrow();
    }
    await expect(parseOperationInput(listOperation("page"),["--since","5m"])).rejects.toThrow("--since");
  });

  test("extracts --all and --max-items and validates usage", () => {
    const flags = extractPaginationFlags(["--limit", "5", "--all", "--max-items", "20"]);
    expect(flags).toEqual({ tokens: ["--limit", "5"], all: true, maxItems: 20 });
    expect(() =>
      assertPaginationUsage(listOperation("page"), { tokens: [], all: false, maxItems: 5 }, false),
    ).toThrow("--max-items requires --all");
    expect(() =>
      assertPaginationUsage(
        { ...listOperation("page"), pagination: undefined },
        { tokens: [], all: true },
        false,
      ),
    ).toThrow("not a paginated list operation");
    expect(() =>
      assertPaginationUsage(listOperation("page"), { tokens: [], all: true }, true),
    ).toThrow("--all cannot be combined with --curl");
  });

  test("follows page-based pagination to the last page", async () => {
    const client = stubClient([
      { data: [1, 2], meta: { page: 1, totalPages: 3, totalItems: 5 } },
      { data: [3, 4], meta: { page: 2, totalPages: 3, totalItems: 5 } },
      { data: [5], meta: { page: 3, totalPages: 3, totalItems: 5 } },
    ]);
    const input = { path: {}, query: {}, headers: {}, cookies: {} };
    const result = await callAllPages(client, listOperation("page"), input);
    expect(result.body).toEqual({
      data: [1, 2, 3, 4, 5],
      meta: { pages: 3, fetchedItems: 5, totalItems: 5, truncated: false },
    });
    expect(client.calls.map((query) => query.page)).toEqual([1, 2, 3]);
  });

  test("rejects repeated pages, missing totals and premature end of results", async () => {
    for (const meta of [{ page: 1, totalPages: 3 }, { page: 2 }, { page: 2, totalPages: 2, totalItems: 3 }]) {
      const client = stubClient([{data: [1], meta: {page: 1, totalPages: 3, totalItems: 3}}, {data: [2], meta}]);
      await expect(callAllPages(client, listOperation("page"), {path: {}, query: {}, headers: {}, cookies: {}}))
        .rejects.toMatchObject({exitCode: 4});
      expect(client.calls).toHaveLength(2);
    }
  });

  test("follows cursors until the server stops returning one", async () => {
    const client = stubClient([
      { data: ["a"], meta: { cursor: "next-1" } },
      { data: ["b"], meta: { cursor: "next-2" } },
      { data: ["c"], meta: {} },
    ]);
    const input = { path: {}, query: {}, headers: {}, cookies: {} };
    const result = await callAllPages(client, listOperation("cursor"), input);
    expect(result.body).toEqual({
      data: ["a", "b", "c"],
      meta: { pages: 3, fetchedItems: 3, truncated: false },
    });
    expect(client.calls.map((query) => query.cursor)).toEqual([
      undefined,
      "next-1",
      "next-2",
    ]);
  });

  test("rejects malformed cursor metadata on subsequent pages", async () => {
    for (const meta of [{ cursor: 123 }, { cursor: false }, [], "next"]) {
      const client = stubClient([{ data: [1], meta: { cursor: "next" } }, { data: [2], meta }]);
      const input = { path: {}, query: {}, headers: {}, cookies: {} };
      await expect(callAllPages(client, listOperation("cursor"), input))
        .rejects.toThrow("--all received invalid cursor metadata");
      expect(client.calls).toHaveLength(2);
    }
  });

  test("bounds oversized final pages without treating the cap as incomplete totals", async () => {
    const data = new Array(250_000).fill("item");
    const client = stubClient([{ data, meta: { page: 1, totalPages: 1, totalItems: data.length } }]);
    const input = { path: {}, query: {}, headers: {}, cookies: {} };
    const result = await callAllPages(client, listOperation("page"), input, 2);
    expect(result.body).toEqual({
      data: ["item", "item"],
      meta: { pages: 1, fetchedItems: 2, totalItems: data.length, truncated: true },
    });
  });

  test("caps items at --max-items and reports truncation", async () => {
    const client = stubClient([
      { data: [1, 2, 3], meta: { page: 1, totalPages: 9, totalItems: 27 } },
    ]);
    const input = { path: {}, query: {}, headers: {}, cookies: {} };
    const result = await callAllPages(client, listOperation("page"), input, 2);
    expect(result.body).toEqual({
      data: [1, 2],
      meta: { pages: 1, fetchedItems: 2, totalItems: 27, truncated: true },
    });
  });

  for (const { cursors, initial, calls } of [
    { cursors: ["a", "a"], initial: undefined, calls: 2 },
    { cursors: ["a", "b", "a"], initial: undefined, calls: 3 },
    { cursors: ["a"], initial: "a", calls: 1 },
  ]) {
    test(`rejects repeated cursors ${cursors.join("/")} from ${initial ?? "start"}`, async () => {
      const client = stubClient(cursors.map((cursor, index) => ({
        data: [index], meta: { cursor },
      })));
      const result = callAllPages(client, listOperation("cursor"), {
        path: {}, query: initial ? { cursor: initial } : {}, headers: {}, cookies: {},
      });
      await expect(result).rejects.toMatchObject({ exitCode: 4 });
      await expect(result).rejects.toThrow("--all received a repeated cursor");
      expect(client.calls.length).toBe(calls);
    });
  }

  test("caps requests at 100 pages regardless of --max-items", async () => {
    let calls = 0;
    const endless = {
      call: async () => {
        calls++;
        return {
          status: 200,
          headers: {},
          body: { data: [calls], meta: { cursor: `next-${calls}` } },
          ok: true,
        } as const;
      },
    };
    const result = await callAllPages(
      endless,
      listOperation("cursor"),
      { path: {}, query: {}, headers: {}, cookies: {} },
      100_000,
    );
    expect(calls).toBe(100);
    expect((result.body as any).meta).toMatchObject({
      pages: 100,
      fetchedItems: 100,
      truncated: true,
    });
  });

  test("returns a failing page unchanged", async () => {
    const failing = {
      call: async () =>
        ({ status: 500, headers: {}, body: { message: "boom" }, ok: false }) as const,
    };
    const result = await callAllPages(
      failing,
      listOperation("page"),
      { path: {}, query: {}, headers: {}, cookies: {} },
    );
    expect(result.status).toBe(500);
    expect(result.ok).toBe(false);
  });

  for (const pagination of ["page", "cursor"] as const) {
    test(`${pagination} pagination rejects malformed later responses instead of reporting complete results`, async () => {
      const client = stubClient([
        { data: [1], meta: { page: 1, totalPages: 2, cursor: "next" } },
        { message: "unexpected response shape" },
      ]);
      const result = callAllPages(client, listOperation(pagination), {
        path: {}, query: {}, headers: {}, cookies: {},
      });
      await expect(result).rejects.toBeInstanceOf(CliError);
      await expect(result).rejects.toMatchObject({ exitCode: 4 });
      await expect(result).rejects.toThrow("--all page 2 has no data array");
      expect(client.calls.length).toBe(2);
    });
  }
});

describe("exit code taxonomy", () => {
  test("dry-run validates one request without fetching or exposing environment credentials", () => scratchCli(async (cli) => {
    const originalFetch = globalThis.fetch;
    const originalSecret = process.env.LANGFUSE_SECRET_KEY;
    process.env.LANGFUSE_SECRET_KEY = "NEVER_PRINT_ENV_SECRET";
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error("unexpected request"); }) as typeof fetch;
    try {
      process.exitCode = 0;
      const output = await cli("--json", "--dry-run", "--host", "https://host.example/proxy", "api", "prompts", "create", "--type", "text", "--name", "draft", "--prompt", "hello");
      expect(process.exitCode).toBe(0);
      const plan = JSON.parse(output.stdout);
      expect(plan.command).toBe("api.plan");
      expect(plan.data.executed).toBe(false);
      expect(plan.data.method).toBe("POST");
      expect(plan.data.url).toBe("https://host.example/proxy/api/public/v2/prompts");
      expect(plan.data.body).toMatchObject({ name: "draft", prompt: "hello", type: "text" });
      expect(plan.data.headers.authorization).toBeUndefined();
      expect(plan.data.authenticationRequired).toBe(true);
      expect(output.stdout).not.toContain("NEVER_PRINT_ENV_SECRET");
      const get = JSON.parse((await cli("--json", "--dry-run", "--host", "https://host.example/proxy", "api", "prompts", "list", "--limit", "1")).stdout);
      expect(get.data.method).toBe("GET");
      expect(get.data).not.toHaveProperty("body");
      expect(get.data.url).toContain("limit=1");
      for (const args of [
        ["--api-version", "auto", "api", "prompts", "list"],
        ["--curl", "api", "prompts", "list"],
        ["api", "prompts", "list", "--all"],
        ["api", "versions", "detect"],
        ["profile", "add", "unsafe", "--host", "https://host.example", "--public-key", "pk"],
        ["api", "prompts", "create", "--type", "chat", "--name", "invalid", "--prompt", "not-json"],
      ]) {
        const rejected = await cli("--json", "--dry-run", ...args);
        expect(process.exitCode).toBe(2);
        expect(rejected.stdout).toBe("");
      }
      const dir = await mkdtemp(join(tmpdir(), "langfuse-plan-file-"));
      try {
        const path = join(dir, "existing.json");
        await writeFile(path, "keep existing output");
        await cli("--dry-run", "--out-file", path, "api", "prompts", "create");
        expect(process.exitCode).toBe(2);
        expect(await readFile(path, "utf8")).toBe("keep existing output");
      } finally { await rm(dir, {recursive: true, force: true}); }
      await cli("--dry-run=false", "api", "prompts", "list");
      expect(process.exitCode).toBe(2);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalSecret === undefined) delete process.env.LANGFUSE_SECRET_KEY;
      else process.env.LANGFUSE_SECRET_KEY = originalSecret;
    }
  }));
  test("unsafe profile hosts fail before writing or sending a request", () => scratchCli(async (cli) => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error("unexpected request"); }) as typeof fetch;
    try {
      const output = await cli("--json", "profile", "add", "unsafe", "--host", "https://u:TOP_SECRET@host.example", "--public-key", "pk");
      expect(process.exitCode).toBe(3);
      expect(output.stdout).toBe("");
      expect(output.stderr).toContain("user information");
      expect(output.stderr).not.toContain("TOP_SECRET");
      expect((await cli("--json", "profile", "list")).stdout).not.toContain("unsafe");
      expect(calls).toBe(0);
    } finally { globalThis.fetch = originalFetch; }
  }));
  const getOperation: ApiOperation = {
    key: "GET /api/public/v2/prompts/{promptName}",
    operationId: "prompts_get",
    method: "GET",
    path: "/api/public/v2/prompts/{promptName}",
    auth: { required: false, schemes: [] },
    command: { resource: "prompts", action: "get" },
    pathParameterOrder: ["promptName"],
    parameters: [
      {
        location: "path",
        name: "promptName",
        cliName: "prompt-name",
        required: true,
        style: "simple",
        explode: false,
        kind: "string",
      },
    ],
  };

  test("missing credentials fail with the configuration exit code", () => {
    const operation: ApiOperation = {
      ...getOperation,
      auth: { required: true, schemes: ["BasicAuth"] },
    };
    try {
      prepareRequest(
        { host: "https://example.com", timeoutMs: 1000 },
        operation,
        { path: { promptName: "x" }, query: {}, headers: {}, cookies: {} },
      );
      throw new Error("expected a configuration error");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(3);
    }
  });

  test("network failures carry exit code 4 and name the request", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("connection refused");
    }) as typeof fetch;
    try {
      await createApiClient({ host: "https://example.com", timeoutMs: 50 }).call(
        getOperation,
        { path: { promptName: "x" }, query: {}, headers: {}, cookies: {} },
      );
      throw new Error("expected a network error");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(4);
      expect((error as CliError).message).toContain(
        "GET https://example.com/api/public/v2/prompts/x",
      );
      expect((error as CliError).message).toContain("connection refused");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("unreadable body files carry the local-failure exit code", async () => {
    const operation: ApiOperation = {
      ...getOperation,
      pathParameterOrder: [],
      parameters: [],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: false,
        fields: [],
      },
    };
    try {
      await parseOperationInput(operation, [
        "--body-file",
        "/nonexistent/cli-test-body.json",
      ]);
      throw new Error("expected a local file error");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(6);
    }
  });

  test("HTTP failures set exit code 5", async () => {
    await expect(writeResult(
      { status: 404, headers: {}, body: { message: "nope" }, ok: false },
      {host: "https://example.com", timeoutMs: 1000, outputMode: "json"},
    )).rejects.toMatchObject({exitCode: 5});
  });
});

describe("result output", () => {
  test("exports an empty response as a JSON null payload", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-cli-test-"));
    const output = join(directory, "response.json");
    try {
      await writeResult(
        { status: 204, headers: {}, body: null, ok: true },
        {
          host: "http://localhost",
          timeoutMs: 1_000,
          outputMode: "json",
          curl: false,
          showSecrets: false,
          outFile: output,
          configFile: Config.empty("/dev/null"),
          store: fileStore(join(directory, "credentials.json")),
          environment: {},
        },
      );

      expect((await Bun.file(output).json()).data).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("profile descriptions", () => {
  test("are stored, listed, shown and cleared", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-cli-profile-"));
    const originalStore = process.env.LANGFUSE_CREDENTIAL_STORE;
    const originalExitCode = process.exitCode;
    process.env.LANGFUSE_CREDENTIAL_STORE = "file";
    process.exitCode = undefined;
    const argv = (...args: string[]) => [
      "node",
      "langfuse-cli",
      "--json",
      "--config-file",
      join(directory, "config.json"),
      ...args,
    ];
    // Every call made through this helper succeeds and prints one JSON envelope.
    const cli = async (...args: string[]): Promise<any> =>
      JSON.parse((await captureOutput(() => run(argv(...args)))).stdout);

    try {
      const added = await cli(
        "profile", "add", "prod",
        "--host", "https://langfuse.example.com",
        "--public-key", "pk-lf-prod",
        "--description", "Production traces",
      );
      expect(added.data).toMatchObject({name: "prod", profile: "prod", description: "Production traces"});
      await cli(
        "profile", "add", "test",
        "--host", "https://test.langfuse.example.com",
        "--public-key", "pk-lf-test",
      );
      const listed = (await cli("profile", "list")).data.profiles as Array<Record<string, unknown>>;
      expect(listed.find((profile) => profile.name === "prod")?.description).toBe(
        "Production traces",
      );
      expect(listed.find((profile) => profile.name === "test")).not.toHaveProperty(
        "description",
      );

      // A description alone keeps the host, so the stored secret is not cleared.
      const updated = await cli("profile", "update", "test", "--description", "Shared test project");
      expect(updated.data).toMatchObject({name: "test", profile: "test", description: "Shared test project"});
      expect(updated.data.secretCleared).toBe(false);
      expect((await cli("profile", "show", "test")).data).toMatchObject({name: "test", profile: "test", description: "Shared test project"});
      const cleared = await cli("profile", "update", "test", "--description", "");
      expect(cleared.data).not.toHaveProperty("description");
      for (const group of ["config", "profile"]) {
        expect((await cli(group, "use", "test")).data).toMatchObject({profile: "test", current: "test"});
      }
      expect((await cli("profile", "remove", "prod")).data).toMatchObject({
        name: "prod", profile: "prod", removed: true, currentProfile: "test",
      });

      const invalid = await captureOutput(() =>
        run(argv("profile", "update", "test", "--description", "two\nlines")),
      );
      expect(invalid.stderr).toContain("one line");
      expect(process.exitCode).toBe(2);
    } finally {
      if (originalStore === undefined) delete process.env.LANGFUSE_CREDENTIAL_STORE;
      else process.env.LANGFUSE_CREDENTIAL_STORE = originalStore;
      process.exitCode = originalExitCode ?? 0;
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("profile --help prints usage instead of failing", async () => {
    const output = await captureOutput(() =>
      run(["node", "langfuse-cli", "profile", "add", "--help"]),
    );
    expect(output.stdout).toContain("langfuse-cli profile add <name>");
    expect(output.stdout).toContain("--description");
    expect(output.stderr).toBe("");
  });
});

describe.skipIf(!contractsLoaded)("api help", () => {
  test("trailing --help after operation options prints usage without reading the request body", () =>
    scratchCli(async (cli) => {
      const result = await cli("api", "prompts", "create", "--body-file", "missing.json", "--help");
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("Usage: langfuse-cli api prompts create");
    }));

  test("--help after a resource or an action prints that help", () =>
    scratchCli(async (cli) => {
      const resource = await cli("api", "projects", "--help");
      expect(resource.stderr).toBe("");
      expect(resource.stdout).toContain("Usage: langfuse-cli api projects <action>");

      const action = await cli("api", "projects", "list", "--help");
      expect(action.stderr).toBe("");
      expect(action.stdout).toContain("Usage: langfuse-cli api projects list");

      const versions = await cli("api", "versions", "--help");
      expect(versions.stderr).toBe("");
      expect(versions.stdout).toContain("Usage: langfuse-cli api versions <action>");
    }));

  test("prints option descriptions whole, wrapped under the description column", () =>
    scratchCli(async (cli) => {
      const help = (columns?: number) =>
        withTerminal(columns, async () =>
          (await cli("--api-version", "3.150.0", "api", "traces", "list", "--help")).stdout,
        );
      const widest = (text: string) =>
        Math.max(...text.split("\n").map((line) => line.length));

      const piped = await help();
      expect(piped).not.toContain("…");
      // Past both the old 100-character help cut and the old 200-character contract cut.
      expect(piped.replace(/\s+/g, " ")).toContain(
        "excluded 'metrics' returns -1 for 'totalCost' and 'latency'.",
      );
      const lines = piped.split("\n");
      const fields = lines.findIndex((line) => line.startsWith("  --fields "));
      expect(lines[fields + 1]).toMatch(/^ {41}\S/);
      // Not a terminal: 100 columns, used to the full.
      expect(widest(piped)).toBeLessThanOrEqual(100);
      expect(widest(piped)).toBeGreaterThan(90);

      expect(widest(await help(90))).toBeLessThanOrEqual(90);
    }));

  test("api versions honors --json and --raw and stays plain text without them", () =>
    scratchCli(async (cli) => {
      const { versions } = await loadContractCatalog();
      const all = versions.map((entry) => entry.version);

      const json = JSON.parse((await cli("--json", "api", "versions", "list")).stdout);
      expect(json.command).toBe("api.versions.list");
      expect(json.data).toEqual({ versions: all });
      expect(JSON.parse((await cli("--raw", "api", "versions", "list")).stdout)).toEqual({
        versions: all,
      });
      expect((await cli("api", "versions", "list")).stdout).toBe(`${all.join("\n")}\n`);
    }));
});

describe("profile API versions", () => {
  test("are stored, listed, shown, updated alone and cleared", () =>
    scratchCli(async (cli) => {
      const json = async (...args: string[]): Promise<any> =>
        JSON.parse((await cli("--json", ...args)).stdout);

      // auto is detected on each call, so saving it needs no contract or network.
      const added = await json(
        "profile", "add", "selfhosted",
        "--host", "https://langfuse.internal.example.com",
        "--public-key", "pk-lf-self",
        "--api-version", "auto",
      );
      expect(added.data.apiVersion).toBe("auto");
      await json(
        "profile", "add", "cloud",
        "--host", "https://cloud.langfuse.com",
        "--public-key", "pk-lf-cloud",
      );
      const listed = (await json("profile", "list")).data.profiles as Array<Record<string, unknown>>;
      expect(listed.find((profile) => profile.name === "selfhosted")?.apiVersion).toBe("auto");
      expect(listed.find((profile) => profile.name === "cloud")).not.toHaveProperty("apiVersion");

      const updated = await json("profile", "update", "cloud", "--api-version", "auto");
      expect(updated.data.apiVersion).toBe("auto");
      expect(updated.data.secretCleared).toBe(false);
      expect((await json("profile", "show", "cloud")).data.apiVersion).toBe("auto");
      const cleared = await json("profile", "update", "cloud", "--api-version", "");
      expect(cleared.data).not.toHaveProperty("apiVersion");
    }));

  test.skipIf(!contractsLoaded)(
    "apply after --api-version and LANGFUSE_API_VERSION, and only to their profile",
    () =>
      scratchCli(async (cli) => {
        const { latest, versions } = await loadContractCatalog();
        const [saved, fromEnvironment, fromFlag] = versions.map((entry) => entry.version);
        const current = async (...args: string[]) =>
          (await cli(...args, "api", "versions", "current")).stdout.trim();

        await cli(
          "profile", "add", "selfhosted",
          "--host", "https://langfuse.internal.example.com",
          "--public-key", "pk-lf-self",
          "--api-version", saved,
        );
        await cli("profile", "use", "selfhosted");
        expect(await current()).toBe(saved);
        process.env.LANGFUSE_API_VERSION = fromEnvironment;
        expect(await current()).toBe(fromEnvironment);
        expect(await current("--api-version", fromFlag)).toBe(fromFlag);
        delete process.env.LANGFUSE_API_VERSION;
        // An explicit host is not the profile's instance.
        expect(await current("--host", "https://other.example.com")).toBe(latest);
      }),
  );

  test.skipIf(!contractsLoaded)("must name a bundled contract unless auto", () =>
    scratchCli(async (cli) => {
      await cli(
        "profile", "add", "selfhosted",
        "--host", "https://langfuse.internal.example.com",
        "--public-key", "pk-lf-self",
        "--api-version", "3",
      );
      // A server version is not a bundled snapshot; auto or a major selects one.
      const rejected = await cli("profile", "update", "selfhosted", "--api-version", "3.162.0");
      expect(rejected.stderr).toContain("Unknown API version 3.162.0");
      expect(process.exitCode).toBe(3);
      const shown = JSON.parse((await cli("--json", "profile", "show", "selfhosted")).stdout);
      expect(shown.data.apiVersion).toBe("3");
    }));
});

describe("configuration recovery", () => {
  test("skills status inspects a missing installation without reading configuration or connecting", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-status-cli-"));
    const originalClaude = process.env.CLAUDE_CONFIG_DIR;
    const originalFetch = globalThis.fetch;
    const originalExit = process.exitCode;
    process.env.CLAUDE_CONFIG_DIR = join(directory, "claude");
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error("unexpected network"); }) as typeof fetch;
    try {
      const path = join(directory, "broken.json");
      await writeFile(path, "TOP_SECRET invalid JSON");
      process.exitCode = 0;
      const output = await captureOutput(() => run(["node", "langfuse-cli", "--config-file", path, "--json", "skills", "status", "--target", "claude"]));
      expect(process.exitCode).toBe(0);
      expect(output.stderr).toBe("");
      const envelope = JSON.parse(output.stdout);
      expect(envelope.command).toBe("skills.status");
      expect(envelope.data[0].status).toBe("missing");
      expect(envelope.data[0].missingFiles).toContain("SKILL.md");
      expect(await Bun.file(join(directory, "claude/skills/langfuse/SKILL.md")).exists()).toBe(false);
      const installed = await captureOutput(() => run(["node", "langfuse-cli", "--config-file", path, "--json", "skills", "install", "--target", "claude"]));
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(installed.stdout).command).toBe("skills.install");
      const checked = await captureOutput(() => run(["node", "langfuse-cli", "--config-file", path, "--json", "skills", "status", "--target", "claude"]));
      expect(JSON.parse(checked.stdout).data[0].status).toBe("current");
      expect(await readFile(path, "utf8")).toBe("TOP_SECRET invalid JSON");
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      process.exitCode = originalExit;
      if (originalClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = originalClaude;
      await rm(directory, {recursive: true, force: true});
    }
  });
  for (const contents of ["TOP_SECRET invalid JSON", JSON.stringify({ profiles: { broken: { host: "https://u:TOP_SECRET@host.example", publicKey: "pk" } } })]) {
    test(`doctor and config path remain usable for ${contents.startsWith("{") ? "invalid host" : "invalid JSON"}`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "langfuse-recovery-"));
      const path = join(directory, "config.json");
      const originalFetch = globalThis.fetch;
      const originalExit = process.exitCode;
      let calls = 0;
      globalThis.fetch = (async () => { calls++; throw new Error("unexpected network request"); }) as typeof fetch;
      try {
        await writeFile(path, contents);
        const output = await captureOutput(() => run(["node", "langfuse-cli", "--config-file", path, "--json", "doctor", "--host", "https://host.example", "--no-update-check"]));
        expect(process.exitCode).toBe(3);
        expect(output.stderr).toBe("");
        expect(output.stdout).not.toContain("TOP_SECRET");
        const report = JSON.parse(output.stdout).data;
        expect(report.healthy).toBe(false);
        expect(report.checks[1].status).toBe("fail");
        expect(report.checks.slice(2, 6).every((check: {status: string}) => check.status === "skipped")).toBe(true);
        expect(report.checks.slice(-2).map((check: {name: string}) => check.name)).toEqual(["package", "skill"]);
        process.exitCode = 0;
        const located = await captureOutput(() => run(["node", "langfuse-cli", "--config-file", path, "--json", "config", "path"]));
        expect(process.exitCode).toBe(0);
        expect(JSON.parse(located.stdout).data.path).toBe(path);
        const shown = await captureOutput(() => run(["node", "langfuse-cli", "--config-file", path, "--json", "config", "show"]));
        expect(process.exitCode).toBe(3);
        expect(shown.stdout).toBe("");
        expect(shown.stderr).not.toContain("TOP_SECRET");
        expect(calls).toBe(0);
        expect(await readFile(path, "utf8")).toBe(contents);
      } finally {
        globalThis.fetch = originalFetch;
        process.exitCode = originalExit;
        await rm(directory, {recursive: true, force: true});
      }
    });
  }
});

describe.skipIf(!contractsLoaded)("doctor contract check", () => {
  test("invalid environment hosts cannot trigger a probe or leak into diagnostics", () => scratchCli(async (cli) => {
    const originalFetch = globalThis.fetch;
    const originalHost = process.env.LANGFUSE_HOST;
    const originalBase = process.env.LANGFUSE_BASE_URL;
    process.env.LANGFUSE_HOST = "https://u:TOP_SECRET@host.example";
    delete process.env.LANGFUSE_BASE_URL;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error("unexpected network request"); }) as typeof fetch;
    try {
      for (const flags of [[], ["--host", "https://u:TOP_SECRET@host.example"], ["--profile", "missing"]]) {
        const output = await cli("--json", "doctor", "--no-update-check", ...flags);
        expect(process.exitCode).toBe(3);
        expect(output.stderr).toBe("");
        expect(output.stdout).not.toContain("TOP_SECRET");
        const checks = JSON.parse(output.stdout).data.checks;
        expect(checks[1].status).toBe("fail");
        expect(checks[3].status).toBe("skipped");
      }
      const detection = await cli("--json", "api", "versions", "detect");
      expect(process.exitCode).toBe(3);
      expect(detection.stdout).toBe("");
      expect(detection.stderr).not.toContain("TOP_SECRET");
      process.exitCode = 0;
      const profiles = await cli("--json", "profile", "list");
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(profiles.stdout).data).toEqual({current: null, profiles: []});
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalHost === undefined) delete process.env.LANGFUSE_HOST;
      else process.env.LANGFUSE_HOST = originalHost;
      if (originalBase === undefined) delete process.env.LANGFUSE_BASE_URL;
      else process.env.LANGFUSE_BASE_URL = originalBase;
    }
  }));

  test("maintenance checks run without a connection and update lookup can be skipped", () =>
    scratchCli(async (cli) => {
      const originalFetch = globalThis.fetch;
      const originalHost = process.env.LANGFUSE_HOST;
      const originalBase = process.env.LANGFUSE_BASE_URL;
      delete process.env.LANGFUSE_HOST;
      delete process.env.LANGFUSE_BASE_URL;
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return Response.json({ tag_name: "v99.0.0" });
      }) as typeof fetch;
      try {
        const output = await cli("--json", "doctor");
        const report = JSON.parse(output.stdout).data;
        expect(report.healthy).toBe(false);
        expect(process.exitCode).toBe(3);
        expect(report.checks.slice(-2).map((check: { name: string }) => check.name)).toEqual(["package", "skill"]);
        expect(report.checks.at(-2).message).toStartWith("update_available:");
        expect(calls).toBe(1);
        const skipped = JSON.parse((await cli("--json", "doctor", "--no-update-check")).stdout).data;
        expect(skipped.checks.at(-2).status).toBe("skipped");
        expect(calls).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
        if (originalHost === undefined) delete process.env.LANGFUSE_HOST;
        else process.env.LANGFUSE_HOST = originalHost;
        if (originalBase === undefined) delete process.env.LANGFUSE_BASE_URL;
        else process.env.LANGFUSE_BASE_URL = originalBase;
      }
    }));

  /**
   * Answers the two requests doctor makes — the health probe, reporting
   * `version`, and the project list — recording each one, with a secret key in
   * the environment so no keyring is involved.
   */
  async function againstServer(
    version: string,
    fn: (requests: string[]) => Promise<void>,
  ): Promise<void> {
    const originalFetch = globalThis.fetch;
    const originalSecret = process.env.LANGFUSE_SECRET_KEY;
    const requests: string[] = [];
    globalThis.fetch = (async (url: string | URL): Promise<Response> => {
      requests.push(String(url));
      return String(url).endsWith("/api/public/health")
        ? Response.json({ status: "OK", version })
        : Response.json({ data: [{ name: "test" }] });
    }) as typeof fetch;
    process.env.LANGFUSE_SECRET_KEY = "sk-lf-test";
    try {
      await fn(requests);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalSecret === undefined) delete process.env.LANGFUSE_SECRET_KEY;
      else process.env.LANGFUSE_SECRET_KEY = originalSecret;
    }
  }

  const selfhosted = [
    "profile", "add", "selfhosted",
    "--host", "https://langfuse.internal.example.com",
    "--public-key", "pk-lf-self",
  ];

  test("names the profile in the fix when the contract in use does not fit the server", () =>
    scratchCli((cli) =>
      againstServer("3.162.0", async (requests) => {
        const catalog = await loadContractCatalog();
        const fit = autoContractVersion(catalog, "3.162.0");
        await cli(...selfhosted);

        const report = JSON.parse((await cli("--json", "--profile", "selfhosted", "doctor", "--no-update-check")).stdout);
        expect(report.data.checks[5]).toEqual({
          name: "contract",
          status: "pass",
          message: `API contract ${catalog.latest} does not fit Langfuse 3.162.0 (auto picks ${fit}): run \`langfuse-cli profile update selfhosted --api-version auto\``,
        });
        // Advice only: still healthy, still exit 0, and no request beyond the usual two.
        expect(report.data.healthy).toBe(true);
        expect(process.exitCode ?? 0).toBe(0);
        expect(requests).toHaveLength(2);

        const table = await cli("--output", "table", "--profile", "selfhosted", "doctor", "--no-update-check");
        expect(table.stdout).toMatch(
          /^contract +pass +API contract \S+ does not fit Langfuse 3\.162\.0 /m,
        );
      }),
    ));

  test("gives the flag or variable as the fix without a profile, or when one of them chose the contract", () =>
    scratchCli((cli) =>
      againstServer("3.162.0", async () => {
        const fix = "pass --api-version auto or set LANGFUSE_API_VERSION=auto";
        const contract = async (...args: string[]): Promise<string> =>
          JSON.parse((await cli("--json", ...args, "doctor", "--no-update-check")).stdout).data.checks[5].message;

        expect(
          await contract("--host", "https://langfuse.internal.example.com", "--public-key", "pk-lf-self"),
        ).toEndWith(fix);

        // Saving auto with the profile would not beat LANGFUSE_API_VERSION.
        await cli(...selfhosted);
        process.env.LANGFUSE_API_VERSION = "4";
        expect(await contract("--profile", "selfhosted")).toEndWith(fix);
      }),
    ));

  test("reports a fit under auto without probing the server again", () =>
    scratchCli((cli) =>
      againstServer("3.162.0", async (requests) => {
        const fit = autoContractVersion(await loadContractCatalog(), "3.162.0");
        await cli(...selfhosted, "--api-version", "auto");

        const report = JSON.parse((await cli("--json", "--profile", "selfhosted", "doctor", "--no-update-check")).stdout);
        expect(report.data.checks[5]).toEqual({
          name: "contract",
          status: "pass",
          message: `API contract ${fit} fits Langfuse 3.162.0`,
        });
        expect(requests).toHaveLength(2);
      }),
    ));
});

describe.skipIf(!contractsLoaded)("offline API discovery", () => {
  test("search finds canonical operations across aliases and snapshots without network requests", () => scratchCli(async (cli) => {
    process.exitCode = 0;
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error("unexpected request"); }) as typeof fetch;
    try {
      const output = await cli("--json", "--api-version", "4.16.0", "api", "search", "PROMPTS", "create");
      expect(process.exitCode).toBe(0);
      const results = JSON.parse(output.stdout);
      expect(results.command).toBe("api.search");
      expect(results.data.some((row: any) => row.command === "api prompts create" && row.method === "POST")).toBe(true);
      expect(new Set(results.data.map((row: any) => row.operationId)).size).toBe(results.data.length);
      const alias = await cli("--json", "api", "search", "prompts-v2", "create");
      expect(JSON.parse(alias.stdout).data.some((row: any) => row.command === "api prompts create")).toBe(true);
      const dir = await mkdtemp(join(tmpdir(), "langfuse-search-"));
      try {
        const broken = join(dir, "config.json");
        await writeFile(broken, "{");
        const offline = await cli("--config-file", broken, "--json", "api", "search", "prompts");
        expect(JSON.parse(offline.stdout).data.length).toBeGreaterThan(0);
        const out = join(dir, "keep.json");
        await writeFile(out, "unchanged");
        expect((await cli("--out-file", out, "api", "search", "prompts")).stdout).toBe("");
        expect(process.exitCode).toBe(0);
        expect(JSON.parse(await readFile(out, "utf8")).data.length).toBeGreaterThan(0);
      } finally { await rm(dir, { recursive: true, force: true }); }
      const none = await cli("--json", "api", "search", "no_such_operation_12345");
      expect(JSON.parse(none.stdout).data).toEqual([]);
      const old = await cli("--json", "--api-version", "3.50.0", "api", "search", "/api/public/experiments");
      expect(JSON.parse(old.stdout).data).toEqual([]);
      const modern = await cli("--json", "--api-version", "4.16.0", "api", "search", "/api/public/experiments");
      expect(JSON.parse(modern.stdout).data.length).toBeGreaterThan(0);
      for (const args of [[], ["   "], ["--typo"], ["prompts", "--typo"]]) {
        await cli("api", "search", ...args);
        expect(process.exitCode).toBe(2);
      }
      await cli("--api-version", "auto", "api", "search", "prompts");
      expect(process.exitCode).toBe(2);
      expect(calls).toBe(0);
    } finally { globalThis.fetch = originalFetch; }
  }));
});


describe.skipIf(!contractsLoaded)("scoped API schema", () => {
  test("returns only the requested resource or canonical operation and rejects typos", () => scratchCli(async (cli) => {
    process.exitCode = 0;
    const full = JSON.parse((await cli("--api-version", "4.16.0", "--json", "api", "schema")).stdout).data;
    const scoped = JSON.parse((await cli("--api-version", "4.16.0", "--json", "api", "schema", "prompts")).stdout).data;
    expect(scoped.resources).toEqual(full.resources.filter((r: any) => r.name === "prompts"));
    expect(scoped.sourceSha256).toBe(full.sourceSha256);
    const one = JSON.parse((await cli("--api-version", "4.16.0", "--json", "api", "schema", "prompts-v2", "create")).stdout).data;
    expect(one.resources).toHaveLength(1);
    expect(one.resources[0].name).toBe("prompts");
    expect(one.resources[0].actions).toHaveLength(1);
    expect(one.resources[0].actions[0]).toEqual(scoped.resources[0].actions.find((a: any) => a.name === "create"));
    const legacy = JSON.parse((await cli("--api-version", "4.16.0", "--json", "api", "__schema", "prompts", "create")).stdout).data;
    expect(legacy).toEqual(one);
    const help = await cli("api", "schema", "--help");
    expect(help.stdout).toContain("[resource] [action]");
    const table = await cli("--api-version", "4.16.0", "--output", "table", "api", "schema", "prompts", "create");
    expect(table.stdout).toContain("api prompts create");
    expect(table.stdout).not.toContain("Resources:");
    for (const args of [["missing-resource"], ["prompts", "missing-action"], ["prompts", "get", "extra"], ["--typo"]]) {
      const rejected = await cli("--json", "api", "schema", ...args);
      expect(process.exitCode).toBe(2);
      expect(rejected.stdout).toBe("");
    }
  }));
});


describe("saved API plans", () => {
  test("saves an offline plan privately and leaves files intact on validation failure", () => scratchCli(async (cli) => {
    const dir = await mkdtemp(join(tmpdir(), "langfuse-save-plan-"));
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error("unexpected request"); }) as typeof fetch;
    try {
      const file = join(dir, "plan.json");
      process.exitCode = 0;
      const output = await cli("--api-version", "4.16.0", "--dry-run", "--out-file", file,
        "api", "prompts", "create", "--type", "text", "--name", "draft", "--prompt", "hello");
      expect(process.exitCode).toBe(0);
      expect(output.stdout).toBe("");
      const saved = await readFile(file, "utf8");
      const plan = JSON.parse(saved).data;
      expect(plan.executed).toBe(false);
      expect(plan.method).toBe("POST");
      expect(plan.body.prompt).toBe("hello");
      expect(plan.headers.authorization).toBeUndefined();
      if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
      await cli("--dry-run", "--out-file", file, "api", "prompts", "create");
      expect(process.exitCode).toBe(2);
      expect(await readFile(file, "utf8")).toBe(saved);
      const directoryTarget = join(dir, "directory");
      await mkdir(directoryTarget);
      const before = await readdir(dir);
      await cli("--dry-run", "--out-file", directoryTarget, "api", "prompts", "list");
      expect(process.exitCode).toBe(6);
      expect((await readdir(dir)).sort()).toEqual(before.sort());
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(dir, {recursive: true, force: true});
    }
  }));

  test.skipIf(process.platform === "win32")("response output replaces a symlink instead of overwriting its target", async () => {
    const dir = await mkdtemp(join(tmpdir(), "langfuse-output-link-"));
    const target = join(dir, "original.json");
    const output = join(dir, "response.json");
    try {
      await writeFile(target, "keep me");
      await symlink(target, output);
      await writeResult({status:200, headers:{}, body:{saved:true}, ok:true}, {
        host:"https://example.com", timeoutMs:1000, outputMode:"json", curl:false, showSecrets:false,
        outFile:output, configFile:Config.empty(join(dir,"config.json")), store:fileStore(join(dir,"credentials.json")), environment:{},
      });
      expect(await readFile(target, "utf8")).toBe("keep me");
      expect(JSON.parse(await readFile(output, "utf8")).data).toEqual({saved:true});
      expect((await stat(output)).mode & 0o777).toBe(0o600);
    } finally { await rm(dir, {recursive:true, force:true}); }
  });
});


describe("unambiguous body sources", () => {
  test("rejects repeated or negated body channels before reading a file", async () => {
    const operation: ApiOperation = {
      operationId:"test", key:"test", method:"POST", path:"/test",
      command:{resource:"test",action:"create"}, pathParameterOrder:[], parameters:[],
      auth:{required:false,schemes:[]}, requestBody:{required:true,contentType:"application/json",fieldFlags:false,fields:[]},
    };
    for (const tokens of [
      ["--body-json", "{}", "--body-json", "null"],
      ["--body-file", "/nonexistent/must-not-read.json", "--body-json", "{}"],
      ["--body-json={}", "--body-file=-"],
      ["--body-file=-", "--body-file=-"],
      ["--no-body-json", "{}"], ["--no-body-file", "/nonexistent/must-not-read.json"],
    ]) {
      await expect(parseOperationInput(operation, tokens)).rejects.toMatchObject({exitCode:2});
    }
    expect((await parseOperationInput(operation, ["--body-json", "null"])).body).toBeNull();
    expect((await parseOperationInput(operation, ["--body-json", '{"value":"--body-file"}'])).body).toEqual({value:"--body-file"});
  });
});


test("ambiguous bodies leave saved plans untouched and send no request", () => scratchCli(async (cli) => {
  const dir = await mkdtemp(join(tmpdir(), "langfuse-body-source-"));
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("unexpected request"); }) as typeof fetch;
  try {
    const file = join(dir, "reviewed.json");
    await writeFile(file, "keep reviewed plan");
    const result = await cli("--api-version", "4.16.0", "--dry-run", "--out-file", file,
      "api", "prompts", "create", "--body-json", '{"type":"text","name":"a","prompt":"first"}',
      "--body-json", '{"type":"text","name":"a","prompt":"second"}');
    expect(process.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(await readFile(file, "utf8")).toBe("keep reviewed plan");
    expect(calls).toBe(0);
  } finally { globalThis.fetch = originalFetch; await rm(dir, {recursive:true, force:true}); }
}));


test("pagination flags honor explicit booleans and reject unsafe item caps", () => {
  expect(extractPaginationFlags(["--all=false"]).all).toBe(false);
  expect(extractPaginationFlags(["--all=true"]).all).toBe(true);
  expect(extractPaginationFlags(["--all"]).all).toBe(true);
  for (const value of ["", "no", "0", "FALSE"]) expect(() => extractPaginationFlags([`--all=${value}`])).toThrow();
  expect(() => extractPaginationFlags(["--all", "--max-items", "9007199254740992"])).toThrow();
});

test("explicit all=false fetches one page even when more pages exist", () => scratchCli(async (cli) => {
  const originalFetch = globalThis.fetch;
  const originalSecret = process.env.LANGFUSE_SECRET_KEY;
  process.env.LANGFUSE_SECRET_KEY = "test-secret";
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input)); calls.push(url.href);
    const page = Number(url.searchParams.get("page") ?? "1");
    return Response.json({data:[{name:`page-${page}`}], meta:{page,totalPages:2,totalItems:2}});
  }) as typeof fetch;
  try {
    process.exitCode = 0;
    const base = ["--host", "https://example.com", "--public-key", "pk-test", "--api-version", "4.16.0", "--json", "api", "prompts", "list"];
    const one = await cli(...base, "--all=false");
    expect(process.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(one.stdout).data.data).toHaveLength(1);
    calls.length = 0;
    const all = await cli(...base, "--all=true");
    expect(calls).toHaveLength(2);
    expect(JSON.parse(all.stdout).data.data).toHaveLength(2);
    calls.length = 0;
    await cli(...base, "--all=false", "--max-items", "2");
    expect(process.exitCode).toBe(2);
    await cli(...base, "--all=invalid");
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSecret === undefined) delete process.env.LANGFUSE_SECRET_KEY;
    else process.env.LANGFUSE_SECRET_KEY = originalSecret;
  }
}));

test("skill show prints the bundled Markdown offline with either spelling", async () => {
  const expected = await readFile(new URL("../plugins/langfuse-cli/skills/langfuse/SKILL.md", import.meta.url), "utf8");
  for (const spelling of ["skill", "skills"]) {
    const result = await captureOutput(() => run(["node", "langfuse-cli", "--profile", "absent", spelling, "show"]));
    expect(result).toEqual({ stdout: expected, stderr: "" });
  }
});

test("common management commands work with an isolated profile and no network", async () => {
  const dir = await mkdtemp(join(tmpdir(), "langfuse-management-"));
  try {
    const file = join(dir, "config.json");
    const config = Config.empty(file);
    config.addProfile("local", "https://example.com", "pk-test");
    await config.save();
    const call = (...args: string[]) => captureOutput(() => run(["node", "langfuse-cli", "--config-file", file, "--output", "json", ...args]));
    for (const args of [["config", "use", "local"], ["config", "set", "default-profile", "local"]]) {
      expect(JSON.parse((await call(...args)).stdout).data.profile).toBe("local");
    }
    expect(JSON.parse((await call("--profile", "local", "auth", "status")).stdout).data.verified).toBe(false);
    expect(JSON.parse((await call("version")).stdout).data.version).toBe((await call("-V")).stdout.trim());
    expect((await call("help", "skill")).stdout).toContain("skill show");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("unknown explicit profiles cannot use the environment host or credentials", () => scratchCli(async cli => {
  const keys = ["LANGFUSE_HOST", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY"] as const;
  const previous = keys.map(key => process.env[key]);
  const fetch = globalThis.fetch;
  let calls = 0;
  try {
    process.env.LANGFUSE_HOST = "https://environment.example";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-fixture";
    process.env.LANGFUSE_SECRET_KEY = "secret-fixture";
    globalThis.fetch = (async () => { calls++; throw new Error("Unexpected request"); }) as typeof fetch;
    const missing = await cli("--profile", "absent", "api", "prompts", "list");
    expect(process.exitCode).toBe(3);
    expect(missing.stdout).toBe("");
    expect(JSON.parse(missing.stderr).error.code).toBe("config");
    expect(missing.stderr).not.toContain("secret-fixture");
    const diagnosed = await cli("--profile", "absent", "doctor", "--no-update-check");
    expect(process.exitCode).toBe(3);
    expect(JSON.parse(diagnosed.stdout).data.healthy).toBe(false);
    expect(calls).toBe(0);
  } finally {
    globalThis.fetch = fetch;
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
}));

test("completion callbacks read explicit configuration and recover from broken JSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "langfuse-completion-config-"));
  try {
    const path = join(directory, "alternate.json");
    const callback = (...args: string[]) => captureOutput(() => run(["node", "langfuse-cli", "__complete", "--config-file", path, ...args]));
    await writeFile(path, JSON.stringify({language: "zh", profiles: {sample: {host: "https://example.com", publicKey: "pk"}}}));
    expect((await callback("profile")).stdout).toContain("list\t列出已保存的 profile\t");
    expect((await callback("profile", "use")).stdout).toContain("sample\thttps://example.com\t");
    await writeFile(path, "{");
    expect((await callback("profile")).stdout).toContain("list\tList saved profiles\t");
    expect(await readFile(path, "utf8")).toBe("{");
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test("security is a macOS-only credential store and never selects a file", async () => {
  await scratchCli(async cli => {
    delete process.env.LANGFUSE_CREDENTIAL_STORE;
    const result = await cli("config", "set", "credential-store", "security", "--migrate");
    if (process.platform !== "darwin") {
      expect(result.stderr).toContain("macOS");
      expect(result.stdout).toBe("");
      return;
    }
    expect(JSON.parse(result.stdout).data).toMatchObject({credentialStore: "security", migrated: 0});
    expect(JSON.parse((await cli("config", "show")).stdout).data).toMatchObject({
      credentialStore: "security", credentialStoreDetails: {id: "security", systemBacked: true},
    });
    await cli("config", "set", "credential-store", "keychain");
    process.env.LANGFUSE_CREDENTIAL_STORE = "security";
    expect(JSON.parse((await cli("config", "show")).stdout).data.credentialStoreDetails.id).toBe("security");
  });
});

test.skipIf(process.platform !== "darwin")("persists backend selection and isolates keychain accounts for sibling configurations", async () => {
  const root = await mkdtemp(join(tmpdir(), "langfuse-mock-keychain-"));
  try {
    const vault = join(root, "mock-vault.json");
    const fixture = join(root, "security");
    const node = Bun.which("node")!;
    await writeFile(fixture, `#!${node}
const fs = require('node:fs');
let args = process.argv.slice(2);
if (args.length === 1 && args[0] === '-i') {
  const line = fs.readFileSync(0, 'ascii');
  if (line.length >= 4096 || line.trim().includes('\\n')) process.exit(1);
  args = line.trim().split(' ');
}
const path = process.env.MOCK_VAULT;
const data = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf8')) : {};
const name = args[args.indexOf('-a') + 1];
if (args[0] === 'find-generic-password') {
  if (!Object.hasOwn(data, name)) process.exit(44);
  process.stdout.write(data[name] + '\\n');
} else {
  if (args[0] === 'add-generic-password') data[name] = args.at(-1) === '-w'
    ? fs.readFileSync(0, 'utf8').split('\\n')[0].slice(0, 128)
    : Buffer.from(args[args.indexOf('-X')+1], 'hex').toString('utf8');
  else if (args[0] === 'delete-generic-password') delete data[name];
  else process.exit(1);
  fs.writeFileSync(path, JSON.stringify(data));
}
`, {mode: 0o700});
    // Redirect the absolute system tool only inside this disposable CLI process.
    const preload = join(root, "mock.cjs");
    await writeFile(preload, `
const child = require('node:child_process');
const original = child.spawn;
child.spawn = (program, ...args) => original(program === '/usr/bin/security' ? ${JSON.stringify(fixture)} : program, ...args);
require('node:module').syncBuiltinESMExports();
`);
    const env = {...process.env, HOME: root, NODE_OPTIONS: "--require=" + preload, MOCK_VAULT: vault};
    delete env.LANGFUSE_CREDENTIAL_STORE;
    const runCli = (config: string, args: string[], input = "", initialFile = false) => {
      const result = Bun.spawnSync([node, resolve(import.meta.dirname, "../bin/langfuse-cli.mjs"), "--config-file", join(root, config), ...args], {
        stdin: Buffer.from(input), env: initialFile ? {...env, LANGFUSE_CREDENTIAL_STORE: "file"} : env,
      });
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      return JSON.parse(result.stdout.toString()).data;
    };
    for (const name of ["one.json", "two.json"]) {
      runCli(name, ["profile", "add", "shared", "--host", "https://example.invalid", "--public-key", "pk"]);
      runCli(name, ["auth", "login", "--profile", "shared", "--secret-key-stdin", "--no-verify"], "fixture-" + name, true);
      expect(runCli(name, ["config", "set", "credential-store", "keychain"], "", true)).toMatchObject({credentialStore: "keychain", migrated: 0});
      expect(runCli(name, ["config", "show"]).credentialStore).toBe("keychain");
      expect(runCli(name, ["profile", "show", "shared"])).toMatchObject({hasSecret: true, store: "file"});
      expect(runCli(name, ["config", "set", "credential-store", "keychain", "--migrate"])).toMatchObject({credentialStore: "keychain", migrated: 1});
      expect(runCli(name, ["config", "set", "credential-store", "keychain", "--migrate"]).migrated).toBe(0);
      expect(JSON.parse(await readFile(join(root, name + ".credentials.json"), "utf8"))).toEqual({});
    }
    expect(Object.values(JSON.parse(await readFile(vault, "utf8"))).sort()).toEqual(["fixture-one.json", "fixture-two.json"]);
    // Rotate into an environment-selected backend, then back into the saved default.
    const login = ["auth", "login", "--profile", "shared", "--secret-key-stdin", "--no-verify"];
    const old = runCli("one.json", ["profile", "show", "shared"], "", true);
    expect(old).toMatchObject({hasSecret: true, store: "macos-keychain"});
    expect(runCli("one.json", login, "rotated-to-file", true).store).toBe("file");
    expect(Object.values(JSON.parse(await readFile(vault, "utf8")))).toEqual(["fixture-two.json"]);
    const file = join(root, "one.json.credentials.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({shared: "rotated-to-file"});
    expect(runCli("one.json", ["profile", "show", "shared"]).store).toBe("file");
    const long = "test-key/+=".repeat(64);
    expect(runCli("one.json", login, long).store).toBe("macos-keychain");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({});
    expect(Object.values(JSON.parse(await readFile(vault, "utf8"))).sort()).toEqual(["fixture-two.json", long]);
    const select = ["config", "set", "credential-store"];
    expect(runCli("one.json", [...select, "security"]).migrated).toBe(0);
    expect(runCli("one.json", ["profile", "show", "shared"]).store).toBe("macos-keychain");
    // Rotating across aliases must never clean up the new value as an old copy.
    expect(runCli("one.json", login, "same-entry").store).toBe("security");
    expect(runCli("one.json", [...select, "keychain", "--migrate"]).migrated).toBe(0);
    expect(runCli("one.json", [...select, "security", "--migrate"]).migrated).toBe(0);
    expect(runCli("one.json", ["profile", "show", "shared"])).toMatchObject({store: "security", hasSecret: true});
    expect(Object.values(JSON.parse(await readFile(vault, "utf8"))).sort()).toEqual(["fixture-two.json", "same-entry"]);
    expect(runCli("one.json", login, "to-file", true).store).toBe("file");
    expect(runCli("one.json", [...select, "security", "--migrate"]).migrated).toBe(1);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({});
    expect(Object.values(JSON.parse(await readFile(vault, "utf8"))).sort()).toEqual(["fixture-two.json", "to-file"]);
    runCli("one.json", ["profile", "remove", "shared"]);
    expect(Object.values(JSON.parse(await readFile(vault, "utf8")))).toEqual(["fixture-two.json"]);
    const denied = Bun.spawnSync([node, resolve(import.meta.dirname, "../bin/langfuse-cli.mjs"), "--config-file", join(root, "two.json"),
      "config", "set", "credential-store", "file", "--migrate"], {stdin: "ignore", env});
    expect(denied.exitCode).toBe(3);
    expect(runCli("two.json", ["config", "show"]).credentialStore).toBe("keychain");
  } finally { await rm(root, {recursive: true, force: true}); }
}, 60_000);

test("Skill roots, aliases and offline installation previews", async () => {
  const dir = await mkdtemp(join(tmpdir(), "langfuse-targets-"));
  const skills = async (...args: string[]) => {
    const { stdout } = await captureOutput(() => run(["node", "langfuse-cli", "skills", ...args, "--json"]));
    return JSON.parse(stdout);
  };
  try {
    const rows = (await skills("targets")).data;
    const path = (id: string) => rows.find((row: { target: string }) => row.target === id).path;
    expect(path("codex")).toBe(path("agents"));
    expect(path("cursor")).toBe(path("agents"));
    expect(path("trae-cn")).toEndWith(".trae-cn/skills");
    const custom = join(dir, "custom root");
    expect((await skills("install", "--dir", custom, "--dry-run")).command).toBe("skills.plan");
    expect(await readdir(dir)).toEqual([]);
    expect((await skills("install", "--dir", custom)).data[0].agent).toBe("custom");
    expect((await skills("status", "--dir", custom)).data[0].status).toBe("current");
    expect((await skills("install", "--dir", custom)).data[0].status).toBe("unchanged");
    expect((await skills("status", "--target", "both")).data.length).toBe(2);
    expect((await skills("status", "--target", "copilot")).data[0].path).toBe(join(path("agents"), "langfuse"));
    await symlink(custom, join(dir,"link"));
    expect((await skills("status","--dir",join(dir,"link"))).data[0].status).toBe("unreadable");
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test("output cannot overwrite configuration before saving language", () => scratchCli(async cli => {
  const file = JSON.parse((await cli("config", "path", "--json")).stdout).data.path;
  await writeFile(file, '{"language":"en"}');
  const nested = join(dirname(file), "sub");
  await mkdir(nested);
  const alias = join(nested, "link");
  await symlink(nested, alias);
  for (const target of [file, file + ".lock", fallbackCredentialPath(file), alias + "/../config.json.lock"]) {
    const result = await cli("config", "set", "language", "zh", "--out-file", target);
    expect(result.stderr).toContain("overwrite");
    expect(await readFile(file, "utf8")).toBe('{"language":"en"}');
  }
  await cli("config", "set", "language", "zh", "--out-file", dirname(file));
  expect(process.exitCode).toBe(6);
  expect(await readFile(file, "utf8")).toBe('{"language":"en"}');
}));

test("Skill checks keep the report and reject output over managed files", () => scratchCli(async cli => {
  const dir = dirname(JSON.parse((await cli("config", "path", "--json")).stdout).data.path);
  const root = join(dir, "project");
  const file = join(root, "langfuse/references/cli.md");
  const status = ["skill", "status", "--dir", root, "--json"];
  const install = ["skills", "install", "--dir", root];
  const checked = await cli(...status, "--check");
  expect(process.exitCode).toBe(1);
  expect(checked.stderr).toBe("");
  expect(JSON.parse(checked.stdout).data[0].status).toBe("missing");
  expect((await cli(...install, "--check")).stderr).toContain("not supported");
  expect((await cli(...install, "--out-file", file)).stderr).toContain("managed Skill");
  expect(await readdir(dir)).toEqual([]);
  process.exitCode = 0;
  await cli(...install);
  expect(JSON.parse((await cli(...status, "--check")).stdout).data[0].status).toBe("current");
  expect(process.exitCode).toBe(0);
  await writeFile(file, "local");
  const alias = join(dir, "alias");
  await symlink(root, alias);
  for (const args of [status, install, [...install, "--dry-run"]]) {
    const failed = await cli(...args, "--out-file", join(alias, "langfuse/references/cli.md"));
    expect(failed.stderr).toContain("managed Skill");
    expect(await readFile(file, "utf8")).toBe("local");
  }
  const report = join(root, "report.json");
  const result = await cli(...status, "--check", "--out-file", report);
  expect(process.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(JSON.parse(await readFile(report, "utf8"))).toEqual(JSON.parse((await cli(...status)).stdout));
}));
