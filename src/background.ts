import { loadSettings } from './lib/settings';
import { toItems, groupTabs } from './lib/tabs';
import { validatePlan } from './lib/schema';
import { suggestGroups, toUserFacing, testKey } from './lib/claude';
import { applyPlan, ungroupMoves, type AppliedGroup } from './lib/apply';
import { nanoAvailability, suggestGroupsOnDevice, NANO_BATCH } from './lib/nano';
import { suggestGroupsByRules } from './lib/rules';
import type { Method } from './lib/settings';
import type { ExistingGroup } from './lib/prompt';
import { RUN_KEY, UNDO_KEY, type Message, type Replies, type RunState, type UndoBatch } from './lib/messages';

// Grouping and undo run here (not in the popup) so they finish even if the
// popup is dismissed while Claude is thinking.

const UNDO_LIMIT = 10;
const OWN_PREFIX = chrome.runtime.getURL('');

// ---------- grouping ----------

const running = new Set<number>();

async function setRun(state: RunState) {
  await chrome.storage.session.set({ [RUN_KEY]: state });
}

type Resolved = 'nano' | 'rules' | 'claude';

const METHOD_NAMES: Record<Resolved, string> = { nano: 'on-device AI', rules: 'site rules', claude: 'Claude' };

async function resolveMethod(method: Method): Promise<Resolved> {
  if (method === 'auto') return (await nanoAvailability()) === 'available' ? 'nano' : 'rules';
  return method;
}

async function groupWindow(windowId: number): Promise<Replies['group']> {
  if (running.has(windowId)) throw new Error('Already grouping this window.');
  running.add(windowId);
  try {
    const settings = await loadSettings();
    const method = await resolveMethod(settings.method);
    if (method === 'claude' && !settings.apiKey) throw new Error('Add your Claude API key in Settings, or pick another method.');
    const batchSize = method === 'nano' ? NANO_BATCH : Infinity;

    // Tabs already offered to the model in an earlier batch are not offered again,
    // whether or not they were grouped. Groups made by a batch count as existing for the next.
    const seen = new Set<number>();
    const moves: UndoBatch['moves'] = [];
    const touched: AppliedGroup[] = [];
    let total = 0;
    let failed = 0;

    for (let batch = 0; ; batch++) {
      const [tabs, tabGroups] = await Promise.all([
        chrome.tabs.query({ windowId }),
        chrome.tabGroups.query({ windowId }),
      ]);
      const all = toItems(tabs, { ignorePrefix: OWN_PREFIX, stripQuery: settings.stripQuery }).filter((t) => !seen.has(t.id));
      const groups: ExistingGroup[] = tabGroups.map((g) => ({
        id: g.id,
        title: g.title ?? '',
        color: g.color,
        size: tabs.filter((t) => t.groupId === g.id).length,
        tabs: groupTabs(tabs, g.id, { stripQuery: settings.stripQuery }),
      }));

      if (batch === 0) {
        total = all.length;
        if (total === 0) return finish(windowId, 'No ungrouped tabs to sort.', []);
        if (total === 1 && groups.length === 0) return finish(windowId, 'Only one ungrouped tab, nothing to group.', []);
      }
      if (all.length === 0) break;

      const items = all.slice(0, batchSize).map((t, i) => ({ ...t, i }));
      for (const t of items) seen.add(t.id);
      await setRun({ status: 'running', windowId, at: Date.now(), tabs: total - all.length + items.length });

      const plan = method === 'rules'
        ? suggestGroupsByRules(items, groups)
        : method === 'nano'
          ? await suggestGroupsOnDevice({ items, groups, minGroupSize: settings.minGroupSize })
          : await suggestGroups({ apiKey: settings.apiKey, model: settings.model, items, groups, minGroupSize: settings.minGroupSize });
      const resolved = validatePlan(plan, items, groups, settings.minGroupSize);
      const result = await applyPlan(windowId, resolved, { collapseNew: settings.collapseNew });
      failed += result.failed;
      for (const g of result.applied) {
        moves.push(...g.tabIds.map((tabId) => ({ tabId, groupId: g.groupId })));
        const prev = touched.find((t) => t.groupId === g.groupId);
        if (prev) prev.tabIds.push(...g.tabIds);
        else touched.push({ ...g, tabIds: [...g.tabIds] });
      }
    }

    if (moves.length) await pushUndo({ at: Date.now(), moves });

    const created = touched.filter((g) => g.created).length;
    const joined = touched.length - created;
    const parts = [`Grouped ${moves.length} of ${total} tab${total === 1 ? '' : 's'}`];
    if (created) parts.push(`${created} new group${created === 1 ? '' : 's'}`);
    if (joined) parts.push(`${joined} existing`);
    parts.push(`via ${METHOD_NAMES[method]}`);
    let message = moves.length ? `${parts.join(' · ')}.` : `Nothing worth grouping (${METHOD_NAMES[method]}).`;
    if (failed) message += ` ${failed} group${failed === 1 ? '' : 's'} could not be applied.`;
    return finish(windowId, message, touched.map((g) => g.groupId), moves.length);
  } catch (err) {
    const message = toUserFacing(err).message;
    await setRun({ status: 'error', windowId, at: Date.now(), message });
    throw new Error(message);
  } finally {
    running.delete(windowId);
  }
}

async function finish(windowId: number, message: string, groupIds: number[], moved = 0) {
  await setRun({ status: 'done', windowId, at: Date.now(), message, groupIds });
  return { message, moved };
}

// ---------- undo ----------

async function readUndo(): Promise<UndoBatch[]> {
  const { [UNDO_KEY]: stack = [] } = await chrome.storage.session.get(UNDO_KEY);
  return stack as UndoBatch[];
}

async function pushUndo(batch: UndoBatch) {
  const stack = await readUndo();
  stack.push(batch);
  await chrome.storage.session.set({ [UNDO_KEY]: stack.slice(-UNDO_LIMIT) });
}

async function undoLast(): Promise<Replies['undo']> {
  const stack = await readUndo();
  const batch = stack.pop();
  if (!batch) return { ungrouped: 0, total: 0 };
  await chrome.storage.session.set({ [UNDO_KEY]: stack });
  const ungrouped = await ungroupMoves(batch.moves);
  await chrome.storage.session.remove(RUN_KEY);
  return { ungrouped, total: batch.moves.length };
}

// ---------- messages ----------

chrome.runtime.onMessage.addListener((msg: Message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  const handlers: Record<Message['type'], () => Promise<unknown>> = {
    group: () => groupWindow((msg as Extract<Message, { type: 'group' }>).windowId),
    undo: () => undoLast(),
    nanoStatus: async () => ({ availability: await nanoAvailability() }),
    testKey: async () => {
      const { apiKey, model } = msg as Extract<Message, { type: 'testKey' }>;
      return { name: await testKey(apiKey, model) };
    },
  };
  const handler = handlers[msg?.type];
  if (!handler) return false;
  handler().then(sendResponse, (err) => sendResponse({ error: String(err?.message ?? err) }));
  return true; // async response
});

// A run interrupted by a service worker restart would otherwise look stuck forever.
chrome.runtime.onStartup.addListener(() => chrome.storage.session.remove(RUN_KEY));
chrome.storage.session.get(RUN_KEY).then(({ [RUN_KEY]: run }) => {
  if ((run as RunState | undefined)?.status === 'running' && running.size === 0) {
    chrome.storage.session.remove(RUN_KEY);
  }
});
