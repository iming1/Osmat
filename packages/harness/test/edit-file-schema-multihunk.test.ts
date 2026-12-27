import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  WireToolCall,
  WireToolSchema,
  WireTurnRequest,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  PRODUCTION_CODEMODE_DTS,
  analyzeTaskPrompt,
  buildHarnessToolSchemas,
  compileThreeTierSystemPrompt,
  routeTaskAndModel,
  validateToolCallArguments,
} from '../src/index.js';
import {
  buildAnthropicMessagesBody,
  buildGeminiGenerateContentBody,
  buildOpenAiCompletionsBody,
  buildOpenAiResponsesBody,
} from '@osmat/plugins';
import { executeQuickJsWasiCodemode } from '../../../apps/server/src/quickjs-runner.js';

const MODEL: ModelDescriptor = {
  id: 'claude-sonnet-4-5',
  displayName: 'Claude Sonnet 4.5',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 95,
  tierReasons: ['frontier autonomy'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const DIY: OsmatDiyProfile = {
  profileName: 'Edit File Schema Regression',
  selfHostedSiteUrl: 'https://osmat.example.invalid',
  defaultExecutionPlane: 'workstation-remote',
  defaultHarnessMode: 'auto',
  liveApiEndpoint: 'http://127.0.0.1:3425/v1',
  liveApiKey: 'test-key',
  compactionThresholdPct: 78,
  enableModelSelfCompaction: true,
  enableHashlineOnWeakModels: true,
  customSystemPreamble: 'Maintain strict LF line endings.',
  tierOverrides: {},
  forcedGuards: [],
  enabledPlugins: [],
};

function makeDecision(hashlineEnabled: boolean) {
  const prompt = 'Edit multiple hunks in src/app.ts';
  const mode = hashlineEnabled ? 'omo-guarded' : 'pi-sovereign';
  const decision = routeTaskAndModel(MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, mode);
  return { ...decision, hashlineEnabled };
}

function getEditSchema(hashlineEnabled: boolean): WireToolSchema {
  const schema = buildHarnessToolSchemas(makeDecision(hashlineEnabled)).find((s) => s.name === 'edit_file');
  if (!schema) throw new Error('edit_file schema missing');
  return schema;
}

function makeWireRequest(tools: WireToolSchema[]): WireTurnRequest {
  return {
    model: MODEL,
    endpointBase: 'https://example.invalid',
    apiKey: 'test-key',
    sessionId: 'sess-edit-schema',
    systemBlocks: ['System prompt'],
    messages: [{ role: 'user', content: 'Update src/app.ts with multi-hunk edits.' }],
    tools,
    effort: 'medium',
    maxOutputTokens: 1024,
  };
}

function makeCall(input: Record<string, unknown>): WireToolCall {
  return { id: 'tc-edit', name: 'edit_file', input };
}

describe('edit_file schema, wire serializers, validator, and codemode DTS alignment', () => {
  it.each([
    { label: 'default mode (hashlineEnabled=false)', hashlineEnabled: false },
    { label: 'hashline mode (hashlineEnabled=true)', hashlineEnabled: true },
  ])('sets edit_file required to ["path"] while keeping edits[].items required in $label', ({ hashlineEnabled }) => {
    const editSchema = getEditSchema(hashlineEnabled);
    expect(editSchema.inputSchema.required).toEqual(['path']);

    const props = editSchema.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props.replaceAll).toMatchObject({ type: 'boolean' });
    const editsItems = props.edits?.items as Record<string, unknown> | undefined;
    expect(editsItems?.required).toEqual(['oldText', 'newText']);
  });

  it.each([false, true])('propagates edit_file required=["path"] through all four wire serializers (hashlineEnabled=%s)', (hashlineEnabled) => {
    const tools = buildHarnessToolSchemas(makeDecision(hashlineEnabled));
    const req = makeWireRequest(tools);

    const anthropicBody = buildAnthropicMessagesBody(req);
    const anthropicEdit = (anthropicBody.tools as Array<Record<string, unknown>>).find((t) => t.name === 'edit_file');
    const anthropicSchema = anthropicEdit?.input_schema as Record<string, unknown>;
    expect(anthropicSchema.required).toEqual(['path']);
    expect(((anthropicSchema.properties as Record<string, Record<string, unknown>>).edits?.items as Record<string, unknown>).required).toEqual(['oldText', 'newText']);

    const responsesBody = buildOpenAiResponsesBody(req);
    const responsesEdit = (responsesBody.tools as Array<Record<string, unknown>>).find((t) => t.name === 'edit_file');
    const responsesSchema = responsesEdit?.parameters as Record<string, unknown>;
    expect(responsesSchema.required).toEqual(['path']);
    expect(((responsesSchema.properties as Record<string, Record<string, unknown>>).edits?.items as Record<string, unknown>).required).toEqual(['oldText', 'newText']);

    const chatBody = buildOpenAiCompletionsBody(req);
    const chatEdit = (chatBody.tools as Array<{ function: Record<string, unknown> }>).find((t) => t.function.name === 'edit_file');
    const chatSchema = chatEdit?.function.parameters as Record<string, unknown>;
    expect(chatSchema.required).toEqual(['path']);
    expect(((chatSchema.properties as Record<string, Record<string, unknown>>).edits?.items as Record<string, unknown>).required).toEqual(['oldText', 'newText']);

    const geminiBody = buildGeminiGenerateContentBody(req);
    const geminiDecls = (geminiBody.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>)[0]!.functionDeclarations;
    const geminiEdit = geminiDecls.find((t) => t.name === 'edit_file');
    const geminiSchema = geminiEdit?.parameters as Record<string, unknown>;
    expect(geminiSchema.required).toEqual(['path']);
    expect(((geminiSchema.properties as Record<string, Record<string, unknown>>).edits?.items as Record<string, unknown>).required).toEqual(['oldText', 'newText']);
  });

  it.each([false, true])('validates single-hunk, anchor, and multi-hunk edit_file calls accurately (hashlineEnabled=%s)', (hashlineEnabled) => {
    const schema = getEditSchema(hashlineEnabled);

    // Valid multi-hunk calls without top-level oldText/newText
    expect(validateToolCallArguments(makeCall({
      path: 'src/app.ts',
      edits: [
        { oldText: 'const a = 1;', newText: 'const a = 2;' },
        { oldText: 'debug()', newText: '', replaceAll: true },
      ],
    }), schema)).toBeNull();

    // Valid single-hunk and anchor calls, including empty string deletion
    expect(validateToolCallArguments(makeCall({ path: 'src/app.ts', oldText: 'a', newText: 'b' }), schema)).toBeNull();
    expect(validateToolCallArguments(makeCall({ path: 'src/app.ts', oldText: 'a', newText: '' }), schema)).toBeNull();
    expect(validateToolCallArguments(makeCall({ path: 'src/app.ts', startAnchor: '1#AA', newText: 'b' }), schema)).toBeNull();
    expect(validateToolCallArguments(makeCall({ path: 'src/app.ts', startAnchor: '1#AA', newText: '' }), schema)).toBeNull();

    // Reject missing or null newText for non-batch calls
    expect(validateToolCallArguments(makeCall({ path: 'src/app.ts', oldText: 'a' }), schema)).toContain('newText');
    expect(validateToolCallArguments(makeCall({ path: 'src/app.ts', oldText: 'a', newText: null }), schema)).toContain('newText');
    expect(validateToolCallArguments(makeCall({ path: 'src/app.ts', startAnchor: '1#AA' }), schema)).toContain('newText');
    expect(validateToolCallArguments(makeCall({ path: 'src/app.ts', startAnchor: '1#AA', newText: null }), schema)).toContain('newText');
    expect(validateToolCallArguments(makeCall({ path: 'src/app.ts', oldText: 'a', newText: 42 }), schema)).toContain('must be a string');

    // Reject empty edits[] when neither oldText nor startAnchor is provided
    expect(validateToolCallArguments(makeCall({ path: 'src/app.ts', edits: [] }), schema)).toContain('edits');

    // Reject mixing anchors with oldText or edits[], and endAnchor without startAnchor
    expect(validateToolCallArguments(makeCall({
      path: 'src/app.ts',
      startAnchor: '1#AA',
      edits: [{ oldText: 'a', newText: 'b' }],
    }), schema)).toContain('cannot mix');
    expect(validateToolCallArguments(makeCall({
      path: 'src/app.ts',
      startAnchor: '1#AA',
      oldText: 'a',
      newText: 'b',
    }), schema)).toContain('cannot mix');
    expect(validateToolCallArguments(makeCall({
      path: 'src/app.ts',
      endAnchor: '2#BB',
      newText: 'b',
    }), schema)).toContain('endAnchor');

    // Reject malformed edits[] items
    expect(validateToolCallArguments(makeCall({
      path: 'src/app.ts',
      edits: [{ oldText: 'a', newText: 123 }],
    }), schema)).toContain('string "oldText" and "newText"');
    expect(validateToolCallArguments(makeCall({
      path: 'src/app.ts',
      edits: [{ oldText: null, newText: 'b' }],
    }), schema)).toContain('string "oldText" and "newText"');
  });

  it('aligns PRODUCTION_CODEMODE_DTS with quickjs-runner.ts multi-hunk edits[] and replaceAll support', async () => {
    expect(PRODUCTION_CODEMODE_DTS).toContain(
      'edit_file(args: { path: string; oldText?: string; newText?: string; replaceAll?: boolean; edits?: Array<{ oldText: string; newText: string; replaceAll?: boolean }>; startAnchor?: string; endAnchor?: string; readToken?: string }): Promise<{ ok: boolean; path: string }>;',
    );

    const decision = makeDecision(false);
    const codemodeTool = buildHarnessToolSchemas(decision).find((s) => s.name === 'codemode');
    expect(codemodeTool?.description).toContain(PRODUCTION_CODEMODE_DTS);

    const promptCompiled = compileThreeTierSystemPrompt({
      decision: makeDecision(true),
      diy: DIY,
      model: MODEL,
      prompt: 'batch edit',
      activeToolNames: ['codemode'],
    });
    expect(promptCompiled.systemBlocks.join('\n')).toContain(PRODUCTION_CODEMODE_DTS);

    const receivedEdits: Array<Record<string, unknown>> = [];
    const workspace: WorkspaceOperations = {
      rootDir: '/mock-workspace',
      listFiles: async () => [{ path: 'src/app.ts', sizeBytes: 32 }],
      readFile: async ({ path }) => ({
        ok: true,
        path,
        content: 'const a = 1;\nconst b = 1;\n',
        totalLines: 2,
        startLine: 1,
        truncated: false,
        readToken: 'tok-1',
      }),
      writeFile: async ({ path, content }) => ({ ok: true, path, bytesWritten: content.length }),
      editFile: async (args) => {
        receivedEdits.push(args as unknown as Record<string, unknown>);
        return { ok: true, path: args.path };
      },
      deleteFile: async ({ path }) => ({ ok: true, path }),
      execShell: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 1 }),
    };

    const res = await executeQuickJsWasiCodemode(
      [
        "await tools.read_file({ path: 'src/app.ts' });",
        "const r1 = await tools.edit_file({ path: 'src/app.ts', edits: [{ oldText: 'const a = 1;', newText: 'const a = 2;' }] });",
        "const r2 = await tools.edit_file({ path: 'src/app.ts', oldText: '1', newText: '3', replaceAll: true });",
        'return { r1, r2 };',
      ].join('\n'),
      { workspace, productionOnly: true },
    );

    expect(res.ok).toBe(true);
    expect(receivedEdits).toHaveLength(2);
    expect(receivedEdits[0]?.edits).toEqual([{ oldText: 'const a = 1;', newText: 'const a = 2;' }]);
    expect(receivedEdits[1]?.replaceAll).toBe(true);
  });
});
