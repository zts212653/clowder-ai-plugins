import type {
  BehaviorCase,
  CompanionAppAssistState,
  CompanionCommand,
  CompanionDeskState,
  CompanionEvent,
  CompanionReply,
  CompanionScene,
  ConfigurationField,
  DataDeclaration,
  ExpectedVerdict,
  M0CAckInput,
  M0CSubscribeInput,
  MessagingErrorCode,
  OperationActionResult,
  PackageIcon,
  PluginManifest,
  PluginTestResult,
  RuntimeDeclaration,
  SideEffectAssertion,
} from './contract.generated.js';
import {
  M0CACK_INPUT_KEYS,
  M0CSUBSCRIBE_INPUT_KEYS,
  MESSAGING_ERROR_CODE_VALUES,
} from './contract.generated.js';

// Generated runtime key sets must name exactly the fields of the generated
// type they mirror (compile-time guard against generator regressions).
type ExactKeys<T, K extends string> =
  [keyof T & string] extends [K] ? [K] extends [keyof T & string] ? true : false : false;

const _subscribeInputKeys: ExactKeys<
  M0CSubscribeInput,
  (typeof M0CSUBSCRIBE_INPUT_KEYS)[number]
> = true;
const _ackInputKeys: ExactKeys<M0CAckInput, (typeof M0CACK_INPUT_KEYS)[number]> = true;

// Generated enum values must be identical to the MessagingErrorCode union.
type ExactStringUnion<A, B> =
  [A] extends [B] ? [B] extends [A] ? true : false : false;
const _messagingErrorCodeValues: ExactStringUnion<
  MessagingErrorCode,
  (typeof MESSAGING_ERROR_CODE_VALUES)[number]
> = true;

void [_subscribeInputKeys, _ackInputKeys, _messagingErrorCodeValues];

const readyAppAssist: CompanionAppAssistState = {
  scopeRef: 'scope-a',
  revision: 1,
  status: 'ready',
  offer: { offerRef: 'offer-a', appName: 'Fixture Writer' },
};

const suspendedAppAssist: CompanionAppAssistState = {
  scopeRef: 'scope-a',
  revision: 2,
  status: 'suspended',
  offer: null,
};

function appAssistLabel(state: CompanionAppAssistState): string | null {
  if (state.status !== 'ready' || !state.offer) return null;
  return state.offer.appName;
}

// @ts-expect-error app-assist status is a closed public union.
const invalidAppAssistStatus: CompanionAppAssistState = { scopeRef: 'scope-a', revision: 1, status: 'arbitrary', offer: null };

// @ts-expect-error app-assist revision is numeric.
const invalidAppAssistRevision: CompanionAppAssistState = { scopeRef: 'scope-a', revision: 'one', status: 'ready', offer: null };

// @ts-expect-error a non-ready state cannot carry an offer.
const invalidSuspendedAppAssistOffer: CompanionAppAssistState = { scopeRef: 'scope-a', revision: 1, status: 'suspended', offer: { offerRef: 'offer-a', appName: 'Fixture Writer' } };

const readyDesk: CompanionDeskState = {
  scopeRef: 'desk-a',
  revision: 3,
  status: 'ready',
  delivery: {
    deliveryRef: 'delivery-a',
    mode: 'single',
    from: { catId: 'codex61-sol', displayName: 'Watcher', role: 'watcher' },
    items: [{ itemRef: 'item-a', kind: 'work', title: 'Sheet', source: {}, action: 'open', thumbnail: true }],
    more: 0,
  },
};

const offDesk: CompanionDeskState = { scopeRef: 'desk-a', revision: 4, status: 'off', delivery: null };

function deskTitles(state: CompanionDeskState): readonly string[] {
  if (state.status !== 'ready' || !state.delivery) return [];
  return state.delivery.items.map((item) => item.title);
}

const deskOpen: CompanionCommand = { kind: 'desk.settle', scopeRef: 'desk-a', deliveryRef: 'delivery-a', action: 'open', itemRef: 'item-a' };

// @ts-expect-error desk status is a closed public union.
const invalidDeskStatus: CompanionDeskState = { scopeRef: 'desk-a', revision: 1, status: 'unsupported', delivery: null };

// @ts-expect-error an inactive desk cannot carry a delivery.
const invalidOffDeskDelivery: CompanionDeskState = { scopeRef: 'desk-a', revision: 1, status: 'off', delivery: readyDesk.delivery };

const deskAvatarRead: CompanionCommand = { kind: 'desk.avatar.read', scopeRef: 'desk-a', deliveryRef: 'delivery-a' };

// @ts-expect-error the renderer never names whose avatar to read.
const invalidDeskAvatarRead: CompanionCommand = { kind: 'desk.avatar.read', scopeRef: 'desk-a', deliveryRef: 'delivery-a', catId: 'codex61-sol' };

// @ts-expect-error desk settlement actions are closed.
const invalidDeskAction: CompanionCommand = { kind: 'desk.settle', scopeRef: 'desk-a', deliveryRef: 'delivery-a', action: 'accept' };

const bodyHit: CompanionCommand = { kind: 'body.hit', rects: [{ x: 600, y: 700, width: 120, height: 90 }] };
const sceneReport: CompanionCommand = { kind: 'scene.report', snapshot: { schemaVersion: 1, hat: { askew: true } }, dirty: ['hat'] };
const sceneNotFound: CompanionScene = { kind: 'scene', status: 'not_found' };
const sceneAnswer: CompanionReply = { kind: 'scene', status: 'found', revision: 3, snapshot: { schemaVersion: 1 } };
const bodyArea: CompanionEvent = { kind: 'body-area', width: 1440, height: 875 };
const sizedBodyArea: CompanionEvent = { kind: 'body-area', width: 1440, height: 875, standHeight: 150 };
const fieldsBodyArea: CompanionEvent = { kind: 'body-area', width: 1440, height: 875, sceneFields: ['pose', 'box'] };
const boxReport: CompanionCommand = { kind: 'scene.report', snapshot: { schemaVersion: 1, box: { x: 0.4 } }, dirty: ['box'] };

// @ts-expect-error the Host names scene fields from the closed set only.
const invalidBodyAreaField: CompanionEvent = { kind: 'body-area', width: 1440, height: 875, sceneFields: ['clock'] };

// @ts-expect-error the box stands on the floor: it has a place along it, never a height.
const invalidBoxHeight: CompanionCommand = { kind: 'scene.report', snapshot: { schemaVersion: 1, box: { x: 0.4, y: 1 } }, dirty: ['box'] };

// @ts-expect-error the Host sends the cat's standing height in pixels, never the ball size setting itself.
const invalidBodyAreaSize: CompanionEvent = { kind: 'body-area', width: 1440, height: 875, ballSize: 72 };
const bodyPreferencesOff: CompanionEvent = { kind: 'body-preferences', behaviorEnabled: false };

// @ts-expect-error the event always carries the setting; a body keeps it on only before the first one.
const invalidBodyPreferencesEmpty: CompanionEvent = { kind: 'body-preferences' };

// @ts-expect-error the setting is a boolean, never its label or a string.
const invalidBodyPreferencesString: CompanionEvent = { kind: 'body-preferences', behaviorEnabled: 'false' };
const openMenu: CompanionEvent = { kind: 'view-open', panel: 'menu' };

// @ts-expect-error the Host opens only the menu; every other panel opens from it.
const invalidOpenChat: CompanionEvent = { kind: 'view-open', panel: 'chat' };

// @ts-expect-error the panel is placed beside the body anchor; the event names no position.
const invalidOpenPointer: CompanionEvent = { kind: 'view-open', panel: 'menu', pointer: { x: 600, y: 760 } };
const settingsInvalidated: CompanionEvent = { kind: 'settings-invalidated' };

// @ts-expect-error the page reads the values through settings.read; the event carries none.
const invalidSettingsInvalidatedValues: CompanionEvent = { kind: 'settings-invalidated', values: { ballSize: 96 } };

// @ts-expect-error a body names rects in its own window, never a display or desktop position.
const invalidBodyHit: CompanionCommand = { kind: 'body.hit', rects: [{ x: 0, y: 0, width: 10, height: 10, displayId: 1 }] };

// @ts-expect-error scene fields are a closed set the body page owns.
const invalidSceneDirty: CompanionCommand = { kind: 'scene.report', snapshot: { schemaVersion: 1 }, dirty: ['clock'] };

// @ts-expect-error an unreadable archive carries no snapshot to adopt.
const invalidSceneError: CompanionScene = { kind: 'scene', status: 'error', reason: 'corrupt', snapshot: { schemaVersion: 1 } };

const lifecycleCache: DataDeclaration = {
  name: 'compiled-cache',
  dataClass: 'cache',
  strategy: 'lifecycle',
};

const retainedUserData: DataDeclaration = {
  name: 'user-notes',
  dataClass: 'user-authored',
  strategy: 'retained',
};

// @ts-expect-error user-authored data cannot be lifecycle-scoped.
const invalidLifecycleUserData: DataDeclaration = {
  name: 'unsafe-user-notes',
  dataClass: 'user-authored',
  strategy: 'lifecycle',
};

const builtinRuntime: RuntimeDeclaration = {
  transport: 'builtin',
};

const externalRuntime: RuntimeDeclaration = {
  transport: 'stdio',
  entrypoint: 'dist/plugin.js',
};

// @ts-expect-error external runtimes require a launch entrypoint.
const invalidExternalRuntime: RuntimeDeclaration = {
  transport: 'ipc',
};

const selectField: ConfigurationField = {
  key: 'provider',
  label: 'Provider',
  kind: 'select',
  required: true,
  options: [{ value: 'gemini', label: 'Gemini' }],
  default: 'gemini',
};

const booleanField: ConfigurationField = {
  key: 'enabled',
  label: 'Enabled',
  kind: 'boolean',
  required: false,
  default: true,
};

const operationField: ConfigurationField = {
  key: 'login',
  label: 'Log in',
  kind: 'operation',
  required: true,
  target: ['account'],
  actions: [{
    id: 'begin',
    label: 'Begin',
    render: 'button',
    action: { method: 'login.begin' },
  }],
};

const hiddenConditionalField: ConfigurationField = {
  key: 'verificationToken',
  label: 'Verification token',
  kind: 'secret',
  required: true,
  hidden: true,
  requiredWhen: { key: 'mode', value: ['webhook', 'callback'] },
};

const operationResult: OperationActionResult = {
  render: 'status',
  data: { connected: true },
  targetValues: { account: 'owner' },
  advance: true,
  activate: true,
};

const pluginTestResult: PluginTestResult = {
  ok: true,
  message: 'Connected',
  details: { latencyMs: 12 },
};

const staticOnlyManifest: PluginManifest = {
  pluginId: 'dev.clowder.static',
  version: '1.0.0',
  contractVersion: '0.1.0-beta.18',
  name: 'Static package',
  features: [{ id: 'static', name: 'Static', resources: [], }],
};

const svgIcon: PackageIcon = {
  type: 'svg',
  src: 'assets/icon.svg',
};

// @ts-expect-error icon type and filename suffix must agree.
const invalidSvgIcon: PackageIcon = { type: 'svg', src: 'assets/icon.png' };

// @ts-expect-error select configuration fields require options.
const invalidSelectWithoutOptions: ConfigurationField = { key: 'provider', label: 'Provider', kind: 'select', required: true };

// @ts-expect-error non-select configuration fields forbid options.
const invalidStringWithOptions: ConfigurationField = { key: 'model', label: 'Model', kind: 'string', required: false, options: [{ value: 'flash', label: 'Flash' }] };

// @ts-expect-error secret configuration fields forbid defaults.
const invalidSecretDefault: ConfigurationField = { key: 'api-key', label: 'API key', kind: 'secret', required: true, default: 'secret' };

// @ts-expect-error boolean configuration fields require boolean defaults.
const invalidBooleanDefault: ConfigurationField = { key: 'enabled', label: 'Enabled', kind: 'boolean', required: false, default: 'yes' };

// @ts-expect-error operation configuration fields require actions.
const invalidOperationWithoutActions: ConfigurationField = { key: 'login', label: 'Log in', kind: 'operation', required: true };

// @ts-expect-error operation configuration fields forbid defaults.
const invalidOperationDefault: ConfigurationField = { key: 'login', label: 'Log in', kind: 'operation', required: true, actions: [{ id: 'begin', label: 'Begin', render: 'button', action: { method: 'login.begin' } }], default: false };

// @ts-expect-error operation configuration fields are actions, not hidden values.
const invalidHiddenOperation: ConfigurationField = { key: 'login', label: 'Log in', kind: 'operation', required: true, hidden: true, actions: [{ id: 'begin', label: 'Begin', render: 'button', action: { method: 'login.begin' } }] };

// @ts-expect-error operation configuration fields cannot be conditionally required values.
const invalidConditionalOperation: ConfigurationField = { key: 'login', label: 'Log in', kind: 'operation', required: true, requiredWhen: { key: 'mode', value: 'webhook' }, actions: [{ id: 'begin', label: 'Begin', render: 'button', action: { method: 'login.begin' } }] };

const valueBearingAssertion: SideEffectAssertion = {
  target: 'messages',
  assertion: 'state_equals',
  value: [],
};

const valuelessAssertion: SideEffectAssertion = {
  target: 'messages',
  assertion: 'unchanged',
};

// @ts-expect-error value-bearing assertions require value.
const invalidValueBearingAssertion: SideEffectAssertion = { target: 'messages', assertion: 'matches' };

// @ts-expect-error valueless assertions forbid value.
const invalidValuelessAssertion: SideEffectAssertion = { target: 'messages', assertion: 'none', value: [] };

const successVerdict: ExpectedVerdict = {
  status: 'success',
  sideEffects: [valuelessAssertion],
};

const errorVerdict: ExpectedVerdict = {
  status: 'error',
  errorCode: 'VALIDATION',
  sideEffects: [valuelessAssertion],
};

// @ts-expect-error error verdicts require errorCode.
const invalidErrorVerdict: ExpectedVerdict = { status: 'error', sideEffects: [valuelessAssertion] };

// @ts-expect-error success verdicts forbid errorCode.
const invalidSuccessVerdict: ExpectedVerdict = { status: 'success', errorCode: 'VALIDATION', sideEffects: [valuelessAssertion] };

declare const behaviorCaseBase: Pick<BehaviorCase, 'id' | 'invariant' | 'given' | 'expect'>;

const sendBehaviorCase: BehaviorCase = {
  ...behaviorCaseBase,
  when: {
    operation: 'send',
    input: { address: {}, idempotencyKey: 'send-1', payload: {} },
  },
  execution: {
    plane: 'plugin-to-host-wire',
    method: 'messaging.send',
    verdictOracle: { kind: 'behavior-expectation' },
  },
};

// @ts-expect-error send behavior cases must execute messaging.send.
const invalidSendBehaviorCase: BehaviorCase = { ...behaviorCaseBase, when: { operation: 'send', input: { address: {}, idempotencyKey: 'send-1', payload: {} } }, execution: { plane: 'plugin-to-host-wire', method: 'messaging.read', verdictOracle: { kind: 'behavior-expectation' } } };

void [
  operationField,
  operationResult,
  pluginTestResult,
  staticOnlyManifest,
  readyAppAssist,
  suspendedAppAssist,
  appAssistLabel,
  invalidAppAssistStatus,
  invalidAppAssistRevision,
  invalidSuspendedAppAssistOffer,
  readyDesk,
  offDesk,
  deskTitles,
  deskOpen,
  invalidDeskStatus,
  invalidOffDeskDelivery,
  invalidDeskAction,
  deskAvatarRead,
  invalidDeskAvatarRead,
  bodyHit,
  sceneReport,
  sceneNotFound,
  sceneAnswer,
  bodyArea,
  sizedBodyArea,
  fieldsBodyArea,
  boxReport,
  invalidBodyAreaField,
  invalidBoxHeight,
  invalidBodyAreaSize,
  bodyPreferencesOff,
  invalidBodyPreferencesEmpty,
  invalidBodyPreferencesString,
  openMenu,
  invalidOpenChat,
  invalidOpenPointer,
  settingsInvalidated,
  invalidSettingsInvalidatedValues,
  invalidBodyHit,
  invalidSceneDirty,
  invalidSceneError,
  lifecycleCache,
  retainedUserData,
  invalidLifecycleUserData,
  builtinRuntime,
  externalRuntime,
  invalidExternalRuntime,
  selectField,
  booleanField,
  svgIcon,
  invalidSvgIcon,
  invalidSelectWithoutOptions,
  invalidStringWithOptions,
  invalidSecretDefault,
  invalidBooleanDefault,
  invalidOperationWithoutActions,
  invalidOperationDefault,
  valueBearingAssertion,
  valuelessAssertion,
  invalidValueBearingAssertion,
  invalidValuelessAssertion,
  successVerdict,
  errorVerdict,
  invalidErrorVerdict,
  invalidSuccessVerdict,
  sendBehaviorCase,
  invalidSendBehaviorCase,
];

// Original connector UI metadata is additive.
const originalConnectorMetadata: Pick<import('./contract.generated.js').PluginManifest, 'permissions' | 'steps'> = {
  permissions: { label: '飞书' }, steps: [{ text: 'Webhook', mode: 'webhook' }, { text: 'Configure' }],
};
void originalConnectorMetadata;
