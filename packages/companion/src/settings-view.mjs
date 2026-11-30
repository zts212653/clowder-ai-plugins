import { SettingsController } from './settings-controller.mjs';
import { LIVING_SKIN } from './pet-motion-assets.mjs';

const skinLabels = {
  'xianxian-codex': '宪宪 v1',
  'yanyan-codex': '砚砚 v1',
  'ragdoll-v1': '布偶猫',
  'yarn-ball': '猫猫球',
  [LIVING_SKIN]: '宪宪（活猫）',
};
const fieldLabels = {
  dutyCatProfileId: '陪伴者',
  skin: '外观',
  ballSize: '大小',
  behaviorEnabled: '自主活动',
  proactivePolicy: '主动提示',
  personaTone: '人设基调',
  householdReadsAllowed: '资料查询',
  appAssistEnabled: '应用旁问一句',
};

export class SettingsView {
  constructor({ document, client, close, callActive, onValues, livingBody = false,
    expectHostStop = () => false, settleExpectedHostStop = async () => {}, layoutChanged = () => {} }) {
    this.document = document;
    // Only a package on the livingBody contract line offers the living cat; on any other line the option stays hidden.
    this.livingBody = livingBody === true;
    this.$ = id => document.getElementById(id);
    this.close = close;
    this.callActive = callActive;
    this.onValues = onValues;
    this.expectHostStop = expectHostStop;
    this.settleExpectedHostStop = settleExpectedHostStop;
    this.layoutChanged = layoutChanged;
    // What render last wrote into the tone text; a value that differs is a draft not yet committed.
    this.shownTone = null;
    // The size slider while a hand holds it: { moved }; render never moves its thumb meanwhile.
    this.sizeGesture = null;
    this.controller = new SettingsController({ client, changed: state => this.render(state) });
    this.bind();
  }

  bind() {
    this.$('settings-back').onclick = () => {
      if (this.controller.state.page === 'main') this.close();
      else this.controller.navigate('main');
    };
    this.$('settings-partner-open').onclick = () => this.controller.navigate('partner');
    this.$('settings-look-open').onclick = () => this.controller.navigate('look');
    this.$('settings-behavior').onclick = () => void this.controller.requestUpdate(
      'behaviorEnabled', !this.controller.state.values?.behaviorEnabled,
    );
    this.$('settings-proactive').onclick = () => void this.controller.requestUpdate(
      'proactivePolicy', this.controller.state.values?.proactivePolicy === 'quiet-badge' ? 'ambient' : 'quiet-badge',
    );
    this.$('settings-app-assist').onclick = () => void this.controller.requestUpdate(
      'appAssistEnabled', !this.controller.state.values?.appAssistEnabled,
    );
    this.$('settings-documents').onclick = () => {
      const value = !this.controller.state.values?.householdReadsAllowed;
      void this.controller.requestUpdate('householdReadsAllowed', value, { confirm: this.callActive() });
    };
    this.$('settings-tone').onchange = event => {
      const value = event.target.value.replace(/[\r\n]+/gu, ' ').trim();
      event.target.value = value;
      if (!value) event.target.value = this.controller.state.values?.personaTone ?? '';
      this.shownTone = event.target.value;
      if (value) void this.controller.requestUpdate('personaTone', value);
    };
    // Left without a commit: show the newest saved text again (a save's own readback does it after the save).
    this.$('settings-tone').onblur = () => {
      const values = this.controller.state.values;
      if (values && !this.controller.state.saving) this.renderTone(values);
    };
    this.$('settings-tone').oninput = event => {
      event.target.value = event.target.value.replace(/[\r\n]+/gu, ' ');
      this.$('settings-tone-count').textContent = `${Array.from(event.target.value).length} / 200`;
    };
    this.$('settings-tone').onkeydown = event => {
      if (event.key === 'Enter') event.preventDefault();
    };
    const size = this.$('settings-size');
    // A keyboard step commits at once. Inside a pointer gesture only the release decides: Chromium also fires change
    // when a held slider loses focus (Escape, the Host's view-dismiss), and that is a cancel, not a choice.
    size.onchange = event => {
      if (!this.sizeGesture) void this.controller.requestUpdate('ballSize', Number(event.target.value));
    };
    size.onpointerdown = event => {
      this.sizeGesture = { moved: false };
      size.setPointerCapture(event.pointerId);   // the release reaches the slider wherever the hand lets go
    };
    size.oninput = () => { if (this.sizeGesture) this.sizeGesture.moved = true; };
    size.onpointerup = () => this.endSizeGesture(true);
    size.onpointercancel = size.onlostpointercapture = size.onblur = () => this.endSizeGesture(false);
    for (const id of Object.keys(skinLabels)) {
      this.$(`settings-skin-${id}`).onclick = () => void this.controller.requestUpdate('skin', id);
    }
    this.$(`settings-skin-${LIVING_SKIN}`).hidden = !this.livingBody;
    this.$('settings-reset').onclick = () => void this.controller.resetPosition();
    this.$('settings-disable-open').onclick = () => this.controller.requestDisable();
    this.$('settings-confirm-cancel').onclick = () => this.controller.navigate(
      this.controller.state.confirmation?.returnPage ?? 'main',
    );
    this.$('settings-confirm-apply').onclick = async () => {
      const expectsStop = this.callActive() && Boolean(this.controller.state.confirmation);
      if (expectsStop) this.expectHostStop();
      const settlement = await this.controller.confirm();
      if (expectsStop) await this.settleExpectedHostStop(settlement?.callStopped ?? null);
    };
    this.$('settings-retry').onclick = () => void this.controller.retry({ confirm: this.callActive() });
    this.$('settings-reread').onclick = () => void this.controller.load();
    this.$('settings-unavailable-retry').onclick = () => void this.controller.load();
  }

  open() {
    this.sizeGesture = null;   // a gesture the closing panel left unsettled is over; the read below shows the saved size
    this.controller.navigate('main');
    return this.controller.load({ preserveSettlement: true });
  }

  /**
   * Writes the saved tone unless the person is editing it: it has focus, or its text differs from what was last
   * written and was not committed. Their draft, focus and caret stay as they are, even when the tone changed
   * elsewhere; their own commit decides.
   */
  renderTone(values) {
    const tone = this.$('settings-tone');
    const editing = tone.value !== this.shownTone || this.document.activeElement === tone;
    if (this.shownTone === null || !editing) {
      tone.value = values.personaTone;
      this.shownTone = tone.value;
    }
    this.$('settings-tone-count').textContent = `${Array.from(tone.value).length} / 200`;
  }

  renderSize(values) {
    if (!this.sizeGesture) this.$('settings-size').value = String(values.ballSize);
  }

  /**
   * The hand lets go (released) or the gesture ends without a release: pointercancel, lost capture or focus (the
   * panel closing). The first end decides, settled one task later so the release's own change event finds the
   * gesture still open. Only a release of a moved slider whose value is not yet saved is committed, once, even when
   * Chromium fires no change because the hand came back to where it pressed. Otherwise the newest saved size shows.
   */
  endSizeGesture(released) {
    const gesture = this.sizeGesture;
    if (!gesture || gesture.ending) return;
    gesture.ending = true;
    setTimeout(() => {
      if (this.sizeGesture !== gesture) return;
      const value = this.$('settings-size').value;
      const values = this.controller.state.values;
      const commit = released && gesture.moved && Number(value) !== values?.ballSize;
      if (commit) void this.controller.requestUpdate('ballSize', Number(value));   // its saving render keeps the thumb
      this.sizeGesture = null;
      if (!commit && values) this.renderSize(values);
    }, 0);
  }

  setToggle(id, checked) {
    const node = this.$(id);
    node.setAttribute('aria-checked', String(checked));
    node.dataset.checked = String(checked);
  }

  renderRoster(state) {
    const list = this.$('settings-roster');
    list.replaceChildren();
    for (const companion of state.companions ?? []) {
      const row = this.document.createElement('button');
      row.type = 'button';
      row.className = 'settings-choice';
      row.disabled = !companion.available || state.saving;
      row.dataset.settingControl = 'true';
      row.dataset.selected = String(companion.catProfileId === state.values.dutyCatProfileId);
      const name = this.document.createElement('strong');
      const meta = this.document.createElement('span');
      name.textContent = companion.displayName;
      meta.textContent = companion.available ? '' : '暂不可用';
      row.append(name, meta);
      row.onclick = () => void this.controller.requestUpdate('dutyCatProfileId', companion.catProfileId,
        { confirm: this.callActive() });
      list.append(row);
    }
  }

  renderValues(state) {
    const values = state.values;
    if (!values) return;
    const selected = state.companions?.find(item => item.catProfileId === values.dutyCatProfileId);
    this.$('settings-partner-value').textContent = selected
      ? `${selected.displayName}${selected.available ? '' : ' · 暂不可用'}`
      : '已保存的陪伴者 · 暂不可用 · 请重新选择';
    this.$('settings-look-value').textContent = skinLabels[values.skin] ?? values.skin;
    this.setToggle('settings-behavior', values.behaviorEnabled);
    this.setToggle('settings-proactive', values.proactivePolicy === 'quiet-badge');
    this.setToggle('settings-app-assist', values.appAssistEnabled);
    this.setToggle('settings-documents', values.householdReadsAllowed);
    this.renderSize(values);
    this.renderTone(values);
    for (const id of Object.keys(skinLabels)) {
      this.$(`settings-skin-${id}`).dataset.selected = String(values.skin === id);
    }
    this.renderRoster(state);
    this.onValues(values, state);
  }

  savedValue(field, state) {
    const value = state.values?.[field];
    if (field === 'skin') return skinLabels[value] ?? value;
    if (field === 'dutyCatProfileId')
      return state.companions?.find(item => item.catProfileId === value)?.displayName ?? '已保存的陪伴者';
    if (field === 'behaviorEnabled' || field === 'householdReadsAllowed' || field === 'appAssistEnabled')
      return value ? '开启' : '关闭';
    if (field === 'proactivePolicy') return value === 'quiet-badge' ? '开启' : '关闭';
    if (field === 'ballSize') return `${value}`;
    return value;
  }

  noticeText(notice, state) {
    if (!notice) return '';
    if (notice.kind === 'position_reset') return '已回到默认位置';
    if (notice.kind === 'position_reset_failed') return '还没能回到默认位置 · 请重试';
    if (notice.kind === 'disable_failed') return '桌面猫猫球还没有停用 · 请重试';
    const label = fieldLabels[notice.field] ?? '设置';
    const stopped = notice.callStopped ? '通话已结束，' : '';
    if (notice.kind === 'saved') return notice.applies === 'next_call'
      ? `${stopped}${label}已保存 · 下次语音通话生效`
      : `${stopped}${label}已保存`;
    if (notice.kind === 'rejected') {
      if (notice.reason === 'selection_unavailable') return `${stopped}${label}暂不可用 · 请重新选择`;
      if (notice.callStopped) return `通话已结束，${label}未更改`;
      const current = this.savedValue(notice.field, state);
      return current === undefined ? `${label}未保存` : `${label}未保存，仍为“${current}”`;
    }
    if (notice.kind === 'reconciled_saved') return `${stopped}重新读取后确认${label}已保存`;
    if (notice.kind === 'reconciled_not_saved') return notice.callStopped
      ? `通话已结束，${label}未更改` : `重新读取后确认${label}未更改`;
    return `${stopped}${label}的保存结果未确认`;
  }

  renderSettlement(state) {
    for (const id of ['settings-partner-open', 'settings-look-open', 'settings-behavior',
      'settings-proactive', 'settings-app-assist', 'settings-documents', 'settings-tone-field', 'settings-size-field'])
      delete this.$(id).dataset.settlement;
    if (state.notice?.kind !== 'unconfirmed') return;
    const ids = {
      dutyCatProfileId: 'settings-partner-open', skin: 'settings-look-open',
      behaviorEnabled: 'settings-behavior', proactivePolicy: 'settings-proactive',
      appAssistEnabled: 'settings-app-assist',
      householdReadsAllowed: 'settings-documents', personaTone: 'settings-tone-field',
      ballSize: 'settings-size-field',
    };
    const id = ids[state.notice.field];
    if (id) this.$(id).dataset.settlement = 'unconfirmed';
    if (state.notice.field === 'dutyCatProfileId') this.$('settings-partner-value').textContent = '未确认';
    if (state.notice.field === 'skin') this.$('settings-look-value').textContent = '未确认';
  }

  renderConfirmation(state) {
    const confirmation = state.confirmation;
    if (!confirmation) return;
    if (confirmation.kind === 'disable') {
      this.$('settings-confirm-title').textContent = '停用桌面猫猫球';
      this.$('settings-confirm-copy').textContent = '停用后，桌面上不再显示猫猫球，当前语音通话将结束。设置和聊天记录会保留，可在 Cat Café 的“设置 › 插件”中重新启用。';
      this.$('settings-confirm-apply').textContent = '结束语音并停用';
      return;
    }
    const disablingReads = confirmation.field === 'householdReadsAllowed' && confirmation.value === false;
    this.$('settings-confirm-title').textContent = fieldLabels[confirmation.field];
    this.$('settings-confirm-copy').textContent = confirmation.field === 'dutyCatProfileId'
      ? '更换陪伴者将结束当前语音通话。设置保存后，需要由你重新开始通话。'
      : disablingReads
        ? '关闭后，陪伴者在语音通话中无法查询家里的资料。更改这项需要先结束当前通话，之后可重新开始。'
        : '更改资料查询权限需要先结束当前语音通话，之后可由你重新开始。';
    this.$('settings-confirm-apply').textContent = confirmation.field === 'dutyCatProfileId'
      ? '结束语音并更换' : '结束语音并更改';
  }

  render(state) {
    const unavailable = state.phase === 'unavailable';
    const disabled = state.phase === 'disabled';
    const requestedPage = disabled ? 'disabled' : unavailable ? 'unavailable' : state.page;
    const page = requestedPage === 'disable' ? 'confirm' : requestedPage;
    for (const name of ['main', 'partner', 'look', 'confirm', 'unavailable', 'disabled']) {
      this.$(`settings-page-${name}`).hidden = name !== page;
    }
    this.$('settings-loading').hidden = state.phase !== 'loading';
    this.$('settings-title').textContent = page === 'partner' ? '陪伴者'
      : page === 'look' ? '外观'
        : ['confirm', 'disable'].includes(page) ? '' : '设置';
    this.$('settings-unavailable-copy').textContent = state.reason === 'host_upgrade_required'
      ? '这个 Host 版本还不支持猫旁设置。原来的设置入口会继续保留。'
      : '设置暂时读不到，请稍后重试。';
    for (const control of this.$('settings').querySelectorAll('[data-setting-control]')) control.disabled = state.saving;
    if (state.values) this.renderValues(state);
    this.renderSettlement(state);
    this.renderConfirmation(state);
    const text = this.noticeText(state.notice, state);
    this.$('settings-notice').hidden = !text;
    this.$('settings-notice').textContent = text;
    this.$('settings-notice').dataset.kind = state.notice?.kind ?? '';
    this.$('settings-retry').hidden = !state.retry || page === 'confirm';
    this.$('settings-reread').hidden = state.notice?.kind !== 'unconfirmed';
    this.layoutChanged();
  }
}
