const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const root = resolve(__dirname, '..');
const sessionId = 'voidr-cobranca-capture-01';
const generation = 'capture-generation-01';
const captureMetadata = { scenarioName: 'Cobrança Serasa', appName: 'Inside Sales - PME' };
const recordingTab = { tab: { id: 7 } };
const otherTab = { tab: { id: 8 } };

function storageArea(values = {}) {
  return {
    async get(keys) {
      return structuredClone(
        keys === null ? values : Object.fromEntries(keys.map((key) => [key, values[key]])),
      );
    },
    async set(update) {
      Object.assign(values, structuredClone(update));
    },
    async remove(keys) {
      for (const key of [keys].flat()) delete values[key];
    },
  };
}

function launchWorker(storage, seals, failSeal = false) {
  const event = { addListener() {} };
  let listener;
  let sentMessage;
  let currentTab;
  const chrome = {
    storage: { ...storage, onChanged: event },
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`,
      onMessage: {
        addListener: (callback) => {
          listener = callback;
        },
      },
      onStartup: event,
      onInstalled: event,
      async sendMessage() {},
    },
    windows: { onRemoved: event },
    scripting: {
      async executeScript() {
        return [{ result: false }];
      },
      async insertCSS() {},
    },
    tabs: {
      onActivated: event,
      onUpdated: event,
      onCreated: event,
      onRemoved: event,
      async query() {
        return [];
      },
      async get(tabId) {
        assert.equal(tabId, currentTab.id);
        return currentTab;
      },
      async sendMessage(tabId, payload) {
        sentMessage = structuredClone({ tabId, ...payload });
        return { success: true };
      },
    },
    action: { onClicked: event },
    alarms: { onAlarm: event },
  };
  const context = vm.createContext({
    chrome,
    crypto: webcrypto,
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval() {},
    async fetch(url, options) {
      assert.match(url, /\/sessions\/voidr-cobranca-capture-01\/finalize$/);
      const request = JSON.parse(options.body);
      seals.push(request.sessionId);
      if (failSeal && seals.length === 1) return new Response(null, { status: 503 });
      return Response.json({ sealed: true, finalized: true, sealedThrough: 3 });
    },
    importScripts(path) {
      const file = resolve(root, 'background', path);
      vm.runInContext(readFileSync(file, 'utf8'), context, { filename: file });
    },
  });
  vm.runInContext(readFileSync(resolve(root, 'background/background.js'), 'utf8'), context);
  context.quiesceCollectorInTab = async () => ({
    sessionId,
    ok: true,
    flushed: true,
    finalChunkSeq: 3,
  });
  context.focusExistingAssistantWindow = async () => true;
  context.ensureTargetContentScript = async () => {};
  context.bootstrapCollectorInTab = async () => ({ resumed: true, sessionId });

  const dispatch = async (
    action,
    sender = recordingTab,
    lifecycleGeneration = generation,
    data = {},
  ) =>
    new Promise((respond) => {
      assert.equal(listener({ action, lifecycleGeneration, ...data }, sender, respond), true);
    }).then(structuredClone);
  dispatch.resumeRecordingUi = async (tab) => {
    currentTab = tab;
    assert.equal(await context.resumeActiveRecordingInTab(tab.id), true);
    return sentMessage;
  };
  return dispatch;
}

async function reopenPopup(storage, worker) {
  const panel = { innerHTML: '' };
  const sender = { url: 'chrome-extension://test/popup/popup.html' };
  let validationRequests = 0;
  const context = vm.createContext({
    chrome: {
      storage,
      runtime: {
        sendMessage(request, callback) {
          assert.equal(request.action, 'voidr:validateSession');
          assert.equal(request.sessionId, sessionId);
          validationRequests += 1;
          callback({ found: false });
        },
      },
    },
    document: {
      addEventListener() {},
      getElementById: (id) => (id === 'main-extension-content' ? panel : null),
    },
    getIcon: () => '',
    setTimeout,
    console,
  });
  vm.runInContext(readFileSync(resolve(root, 'popup/popup.js'), 'utf8'), context);
  context.getAuthStatus = async () => ({ isAuthenticated: true });
  context.sendRuntimeMessage = ({ action }) => worker(action, sender);
  await context.initializeExtension();
  assert.equal(validationRequests, 0);
  return panel.innerHTML;
}

function activeRecording() {
  return {
    canonicalSessionId: sessionId,
    trackedTabIds: [7],
    lifecycleGeneration: generation,
    lifecycle: 'recording',
    mode: 'test-case',
    testCaseName: captureMetadata.scenarioName,
    appName: captureMetadata.appName,
    initOptions: { apiKey: 'local-collector-fixture' },
  };
}

test('the toolbar position resumes on a different origin in the same capture', async () => {
  const storage = {
    local: storageArea({ voidrActiveRecording: { ...activeRecording(), lifecycleVersion: 3 } }),
    session: storageArea(),
  };
  const firstPage = { tab: { ...recordingTab.tab, url: 'https://first.example/' } };
  const nextPage = { tab: { ...recordingTab.tab, url: 'https://next.example/' } };
  const save = 'voidr:saveRecordingToolbarPosition';
  const position = { x: 144, y: -48 };
  const worker = launchWorker(storage, []);
  assert.deepEqual(await worker(save, firstPage, generation, { position }), { success: true });
  const { voidrActiveRecording: saved } = await storage.local.get(['voidrActiveRecording']);
  assert.equal(saved.lifecycleVersion, 3);

  const resumed = launchWorker(storage, []);
  const payload = await resumed.resumeRecordingUi(nextPage.tab);
  assert.equal(payload.action, 'voidr:resumeRecordingUI');
  assert.equal(payload.tabId, nextPage.tab.id);
  assert.equal(payload.lifecycleGeneration, generation);
  assert.deepEqual(payload.toolbarPosition, position);

  const reset = { position: { x: 0, y: 0 } };
  assert.deepEqual(await resumed(save, otherTab, generation, reset), { success: false });
  assert.deepEqual(await resumed(save, nextPage, 'stale-generation', reset), { success: false });
  assert.deepEqual(await resumed(save, nextPage, generation, { position: { x: '0', y: 0 } }), {
    success: false,
  });
  const { voidrActiveRecording } = await storage.local.get(['voidrActiveRecording']);
  assert.deepEqual(voidrActiveRecording.toolbarPosition, position);

  const nextGeneration = 'capture-generation-02';
  await storage.local.set({
    voidrActiveRecording: { ...activeRecording(), lifecycleGeneration: nextGeneration },
  });
  const fresh = await launchWorker(storage, []).resumeRecordingUi(nextPage.tab);
  assert.equal(fresh.lifecycleGeneration, nextGeneration);
  assert.equal(fresh.toolbarPosition, null);
});

test('a lost stop response is recovered after worker restart and the reopened popup shows the same capture', async () => {
  const storage = {
    local: storageArea({ voidrActiveRecording: activeRecording() }),
    session: storageArea({
      voidrPendingTestCase: { scenarioName: 'Cenário antigo', appName: 'Outro produto' },
    }),
  };
  const remove = storage.local.remove;
  storage.local.remove = async (keys) => {
    if (keys[0] === 'voidrActiveRecording') {
      const { voidrLastCapture } = await storage.session.get(['voidrLastCapture']);
      assert.deepEqual(voidrLastCapture.metadata, captureMetadata);
    }
    await remove(keys);
  };
  const seals = [];
  const worker = launchWorker(storage, seals);
  await worker('voidr:sessionStopped');
  assert.equal((await storage.local.get(['voidrActiveRecording'])).voidrActiveRecording, undefined);

  const restarted = launchWorker(storage, seals);
  const retry = await restarted('voidr:sessionStopped');
  assert.equal(retry.success, true);
  assert.equal(retry.finalized, true);
  assert.equal(retry.sessionId, sessionId);
  assert.deepEqual(retry.sessionIds, [sessionId]);
  assert.deepEqual(retry.captureMetadata, captureMetadata);
  assert.deepEqual(seals, [sessionId]);

  const html = await reopenPopup(storage, restarted);
  assert.match(html, /Sessão capturada/);
  assert.match(html, /Cobrança Serasa/);
  assert.match(html, /Inside Sales - PME/);
  assert.ok(html.includes(sessionId.slice(-12)));
  assert.doesNotMatch(html, /Cenário antigo|Outro produto|Sem nome/);
  assert.deepEqual(await restarted('voidr:sessionStopped'), retry);
});

test('a previous stop or discard cannot change another active generation', async () => {
  const storage = {
    local: storageArea({ voidrActiveRecording: activeRecording() }),
    session: storageArea(),
  };
  const seals = [];
  await launchWorker(storage, seals)('voidr:sessionStopped');
  const next = { ...activeRecording(), lifecycleGeneration: 'capture-generation-next' };
  await storage.local.set({ voidrActiveRecording: next });
  const worker = launchWorker(storage, seals);
  assert.equal((await worker('voidr:sessionStopped', otherTab)).success, false);
  assert.equal((await worker('voidr:sessionStopped')).sessionId, sessionId);
  assert.deepEqual(await worker('voidr:discardSession'), {
    success: false,
    alreadyFinalized: true,
  });
  assert.equal(
    (await storage.local.get(['voidrActiveRecording'])).voidrActiveRecording.lifecycleGeneration,
    next.lifecycleGeneration,
  );
  assert.deepEqual(seals, [sessionId]);
});

test('a real seal failure still retries the same session before publishing the summary', async () => {
  const storage = {
    local: storageArea({ voidrActiveRecording: activeRecording() }),
    session: storageArea(),
  };
  const seals = [];
  const worker = launchWorker(storage, seals, true);
  const failed = await worker('voidr:sessionStopped');
  assert.equal(failed.finalized, false);
  assert.equal(failed.retryable, true);
  assert.equal((await storage.session.get(['voidrLastCapture'])).voidrLastCapture, undefined);
  const retry = await worker('voidr:sessionStopped');
  assert.equal(retry.finalized, true);
  assert.equal(retry.sessionId, sessionId);
  assert.deepEqual(retry.captureMetadata, captureMetadata);
  assert.deepEqual(seals, [sessionId, sessionId]);
});
