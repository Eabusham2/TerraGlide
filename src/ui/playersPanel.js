import { keybinds } from '../core/keybinds.js';
import { settings } from '../core/settings.js';
import { formatDistance } from '../core/units.js';
import { BOOT } from '../core/boot.js';
import { BODIES } from '../geo/bodies.js';
import { bearing, haversine } from '../geo/mercator.js';
import { MAX_HEALTH, TPA_TIMEOUT_S, identify } from '../net/protocol.js';
import { HAS_LINKS, HAS_VOICE } from '../core/platform.js';
import { escapeHtml } from './worldmap.js';

/**
 * Who else is here, and what you can do about them.
 *
 * Every player online, in their colour, with where they are from you — how
 * far and which way, or which world if not this one — and their hearts. Next
 * to each: ask to go to them, ask them to come to you, whisper, and show their
 * trail or what they have discovered on your map. Below them, everyone who has
 * ever been on this world, online or not, so their discoveries can be switched
 * on too.
 *
 * The buttons send the same commands you could type, so the panel and the
 * chat never disagree about what a request is.
 */
export class PlayersPanel {
  /**
   * @param {HTMLElement} root
   * @param {import('../net/session.js').OnlineSession} session
   * @param {() => {lat:number, lon:number}} where
   */
  constructor(root, session, where) {
    this.session = session;
    this.where = where;
    this.open = false;
    /** Proximity voice, when there is one: for the mute buttons. Set by the game. */
    this.voice = null;
    this.element = document.createElement('div');
    this.element.className = 'panel players-panel';
    this.element.hidden = true;
    // Focusable, so the keyboard can stay here after one of its buttons.
    this.element.tabIndex = -1;
    // The list is rebuilt every second; the name box is not, so what you are
    // typing into it survives.
    this.element.innerHTML = `
      <div class="players-dynamic"></div>
      <form class="players-add" autocomplete="off">
        <input type="text" name="who" maxlength="32" placeholder="A player's name" spellcheck="false" list="players-names" />
        <datalist id="players-names"></datalist>
        <button type="submit" class="mini" data-add="friend">Add friend</button>
        <button type="submit" class="mini" data-add="party">Invite to party</button>
      </form>`;
    this.dynamic = this.element.querySelector('.players-dynamic');
    this.form = this.element.querySelector('.players-add');
    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      const input = this.form.querySelector('input');
      const name = input.value.trim();
      if (!name) return;
      const which = event.submitter?.dataset.add ?? 'friend';
      if (which === 'party') this.session.partyCommand('invite', name);
      else this.session.friend('add', name);
      input.value = '';
    });
    root.appendChild(this.element);
    this.element.addEventListener('click', (event) => {
      const button = event.target.closest('[data-action]');
      if (!button) return;
      button.blur();
      // The panel keeps the keyboard, not the page: blurred to the body, B and
      // R went to the game and Escape opened the settings behind the list.
      this.element.focus({ preventScroll: true });
      this.act(button.dataset.action, button.dataset.id, button);
    });
    this.element.addEventListener('change', (event) => {
      const together = event.target.closest('input[data-together]');
      if (together) {
        this.session.partyCommand('together', together.checked ? 'on' : 'off');
        return;
      }
      const box = event.target.closest('input[data-watch]');
      if (!box) return;
      const key = box.dataset.key;
      // "Everyone" is a setting, remembered between visits; the session
      // follows the setting.
      if (key === '*') settings.set(box.dataset.watch === 'explored' ? 'othersDiscoveries' : 'othersTrails', box.checked);
      else this.session.watch(key, { [box.dataset.watch]: box.checked });
      this.render();
    });
    this.element.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        this.close();
      }
    });
    for (const event of ['roster', 'atlas', 'auth', 'friends', 'party', 'partyInvite', 'partyInviteEnd']) {
      session.on(event, () => this.open && this.render());
    }
    // The distances and countdowns tick over once a second — but not under
    // the pointer: rebuilding the list replaces its buttons, and a click that
    // lands on one being replaced does nothing.
    this.timer = setInterval(() => {
      if (this.open && !this.element.matches(':hover')) this.render();
    }, 1000);
  }

  show() {
    this.open = true;
    this.element.hidden = false;
    this.session.requestAtlas();
    this.render();
  }

  close() {
    this.open = false;
    this.element.hidden = true;
  }

  toggle() {
    if (this.open) this.close();
    else this.show();
  }

  act(action, id, button) {
    const p = this.session.remote.get(Number(id));
    switch (action) {
      case 'close':
        return this.close();
      case 'tpa':
        if (p) this.session.chat(`/tpa ${p.handle}`);
        return;
      case 'tpahere':
        if (p) this.session.chat(`/tpahere ${p.handle}`);
        return;
      case 'msg':
        if (p) this.onWhisper?.(p.handle);
        return;
      case 'mute':
        if (p) this.session.mute(p, !this.session.isMuted(p));
        this.render();
        return;
      case 'unmute': {
        const who = this.session.mutes.get(button.dataset.key);
        if (who) this.session.mute(who, false);
        return this.render();
      }
      case 'report':
        // The reason is typed in the chat, where the whole of it can be seen.
        if (p) this.onReport?.(p.handle);
        return;
      case 'accept':
      case 'deny':
        return this.session.answer(Number(id), action === 'accept');
      case 'friend-add':
        return this.session.friend('add', button.dataset.name);
      case 'friend-accept':
        return this.session.friend('accept', button.dataset.name);
      case 'friend-deny':
        return this.session.friend('deny', button.dataset.name);
      case 'friend-remove':
        return this.session.friend('remove', button.dataset.name);
      case 'friend-tpa':
        return this.session.chat(`/tpa ${button.dataset.name}`);
      case 'party-invite':
        return this.session.partyCommand('invite', button.dataset.name);
      case 'party-accept':
      case 'party-deny':
        return this.session.answerParty(Number(id), action === 'party-accept');
      case 'party-leave':
        return this.session.partyCommand('leave');
      case 'party-kick':
        return this.session.partyCommand('kick', button.dataset.name);
      case 'party-leader':
        return this.session.partyCommand('leader', button.dataset.name);
      case 'party-gather':
        return this.session.partyCommand('gather');
      case 'party-mark': {
        const here = this.where();
        return this.session.partyMark(askMarkName(), here.lat, here.lon);
      }
      case 'voice-on':
        // Push to talk, and the party's own channel: whichever of the two the
        // note under the party said was off.
        settings.set('voiceMode', 'push');
        if (!settings.get('partyVoice')) settings.set('partyVoice', true);
        return this.render();
      case 'party-unmark':
        return this.session.partyUnmark(Number(id));
      default:
    }
  }

  render() {
    const session = this.session;
    const me = this.where();
    const units = settings.get('units');
    const list = session.players().slice().sort((a, b) => {
      const sameA = a.world === BOOT.world ? 0 : 1;
      const sameB = b.world === BOOT.world ? 0 : 1;
      return sameA - sameB || (a.distance ?? Infinity) - (b.distance ?? Infinity) || a.name.localeCompare(b.name);
    });
    // Somebody online on another world may still have been here: what they
    // found on this world can be shown like anyone else's.
    const mapped = new Set(session.atlas.map((a) => a.key));
    const rows = list.map((p) => {
      const here = p.world === BOOT.world;
      let where;
      if (!here) where = `on ${escapeHtml(BODIES[p.world]?.name ?? p.world)}`;
      else if (p.now) {
        const d = haversine(me, p.now);
        const deg = ((bearing(me, p.now) * 180) / Math.PI + 360) % 360;
        where = `${formatDistance(d, units)} <i class="players-arrow" style="transform:rotate(${deg.toFixed(0)}deg)"></i>`;
      } else where = 'landing…';
      const hearts = p.dead ? 'dead' : `<i class="heart-icon"></i>${Math.ceil((p.health ?? MAX_HEALTH) / 2)}`;
      const overlay = session.overlays.get(p.key);
      return `
        <li style="--player:${escapeHtml(p.colour)}">
          <i class="players-dot"></i>
          <span class="players-name">${escapeHtml(p.shown)}${p.admin ? ' <em>admin</em>' : ''}${p.talking && !p.dead ? ' <em class="players-talking">talking</em>' : ''}</span>
          <span class="players-where">${where}</span>
          <span class="players-hearts">${hearts}</span>
          <span class="players-buttons">
            <button type="button" class="mini" data-action="tpa" data-id="${p.id}" title="Ask to teleport to ${escapeHtml(p.shown)}">TPA</button>
            <button type="button" class="mini" data-action="tpahere" data-id="${p.id}" title="Ask ${escapeHtml(p.shown)} to teleport to you">Bring</button>
            <button type="button" class="mini" data-action="msg" data-id="${p.id}" title="Whisper">Msg</button>
            ${session.isGuest || p.badge === 'guest' || session.isFriend(p) || session.friends.outgoing.some((f) => f.key === p.key) ? '' : `<button type="button" class="mini" data-action="friend-add" data-name="${escapeHtml(p.handle)}" title="Ask ${escapeHtml(p.shown)} to be friends">Friend</button>`}
            ${session.inParty(p) || (session.party && !session.partyLeader) ? '' : `<button type="button" class="mini" data-action="party-invite" data-name="${escapeHtml(p.handle)}" title="Invite ${escapeHtml(p.shown)} to your party">Party</button>`}
            <button type="button" class="mini${session.isMuted(p) ? ' on' : ''}" data-action="mute" data-id="${p.id}" title="Stop seeing what ${escapeHtml(p.shown)} says, and hearing them">${session.isMuted(p) ? 'Unmute' : 'Mute'}</button>
            ${session.net.has('report') ? `<button type="button" class="mini" data-action="report" data-id="${p.id}" title="Tell whoever runs the server about ${escapeHtml(p.shown)}">Report</button>` : ''}
          </span>
          ${here || mapped.has(p.key) ? `<span class="players-ticks"><label class="players-tick"><input type="checkbox" data-watch="trail" data-key="${escapeHtml(p.key)}" ${overlay?.showTrail ? 'checked' : ''}/> trail</label>
          <label class="players-tick"><input type="checkbox" data-watch="explored" data-key="${escapeHtml(p.key)}" ${overlay?.showExplored ? 'checked' : ''}/> discovered</label></span>` : ''}
        </li>`;
    }).join('');
    const online = new Set(list.map((p) => p.key));
    const offline = session.atlas.filter((a) => !online.has(a.key));
    const requests = [...session.requests.values()].map((r) => {
      const left = Math.max(0, Math.ceil((r.expiresIn ?? TPA_TIMEOUT_S) - (performance.now() - r.at) / 1000));
      return `<li class="players-request">
        <b style="--player:${escapeHtml(r.from.colour)}">${escapeHtml(r.from.shown)}</b>
        ${r.kind === 'tpa' ? 'wants to come to you' : 'wants you to come to them'} · ${left}s
        <button type="button" class="mini primary" data-action="accept" data-id="${r.id}">Accept</button>
        <button type="button" class="mini" data-action="deny" data-id="${r.id}">Deny</button>
      </li>`;
    }).join('');
    const names = this.element.querySelector('#players-names');
    const nameList = list.map((p) => `<option value="${escapeHtml(p.handle)}"></option>`).join('');
    if (names.innerHTML !== nameList) names.innerHTML = nameList;
    const html = `
      <div class="panel-head">
        <h2>Players</h2>
        <span class="players-count">${list.length + 1} online</span>
        <button type="button" class="panel-close" data-action="close">Close <kbd>${escapeHtml(keybinds.labelFor('players'))}</kbd></button>
      </div>
      <div class="players-body">
        ${requests ? `<ul class="players-list">${requests}</ul>` : ''}
        ${this.renderParty(me, units)}
        ${this.renderFriends()}
        <h3>Online</h3>
        <p class="players-you" style="--player:${escapeHtml(session.you?.colour ?? '#ccc')}">
          <i class="players-dot"></i> ${escapeHtml(session.you?.shown ?? '')} (you) · ${escapeHtml(BODIES[BOOT.world].name)}</p>
        ${rows ? `<ul class="players-list">${rows}</ul>` : `<p class="players-empty">Nobody else is online yet.${HAS_LINKS ? ' Send them an invite from the Online panel.' : ''}</p>`}
        ${this.renderMuted()}
        <h3>Discoveries on ${escapeHtml(BODIES[BOOT.world].name)}</h3>
        <label class="players-tick everyone"><input type="checkbox" data-watch="explored" data-key="*" ${session.watchingAll.explored ? 'checked' : ''}/>
          Show everyone's discoveries on the map</label>
        <label class="players-tick everyone"><input type="checkbox" data-watch="trail" data-key="*" ${session.watchingAll.trail ? 'checked' : ''}/>
          Show everyone's paths, in their colours</label>
        ${offline.length ? `<ul class="players-list offline">${offline.map((a) => {
          const overlay = session.overlays.get(a.key);
          return `<li style="--player:${escapeHtml(a.colour)}"><i class="players-dot"></i>
            <span class="players-name">${escapeHtml(identify(a).shown)}</span><span class="players-where">offline</span>
            <label class="players-tick"><input type="checkbox" data-watch="trail" data-key="${escapeHtml(a.key)}" ${overlay?.showTrail ? 'checked' : ''}/> trail</label>
            <label class="players-tick"><input type="checkbox" data-watch="explored" data-key="${escapeHtml(a.key)}" ${overlay?.showExplored ? 'checked' : ''}/> discovered</label></li>`;
        }).join('')}</ul>` : ''}
        <p class="players-help">Type <code>/tpa name</code>, <code>/tpahere name</code>, <code>/tpaccept</code>, <code>/tpdeny</code> in chat
          (<kbd>${escapeHtml(keybinds.labelFor('chat'))}</kbd>) — or use the buttons. Requests last ${TPA_TIMEOUT_S} seconds.
          Friends: <code>/friend add name</code>. Parties: <code>/party invite name</code>, <code>/pc message</code> to talk to the party.
          <code>/mute name</code> hides what somebody says; <code>/report name why</code> tells whoever runs the server.</p>
      </div>`;
    // Only when something changed, and keeping the scroll where it was.
    if (html === this.lastHtml) return;
    this.lastHtml = html;
    const body = this.dynamic.querySelector('.players-body');
    const scroll = body?.scrollTop ?? 0;
    this.dynamic.innerHTML = html;
    const next = this.dynamic.querySelector('.players-body');
    if (next) next.scrollTop = scroll;
  }

  /** Who you have muted and is not in the list above to be unmuted there. */
  renderMuted() {
    const here = new Set(this.session.players().map((p) => p.key));
    const away = [...this.session.mutes.values()].filter((m) => !here.has(m.key));
    if (!away.length) return '';
    return `<h3>Muted</h3><ul class="players-list offline">${away.slice(-20).map((m) => `<li>
      <span class="players-name">${escapeHtml(m.shown)}</span><span class="players-where">offline</span>
      <span class="players-buttons"><button type="button" class="mini" data-action="unmute" data-key="${escapeHtml(m.key)}">Unmute</button></span></li>`).join('')}</ul>`;
  }

  /** Your party: who, where, the tick for teleporting together, its waypoints. */
  renderParty(me, units) {
    const session = this.session;
    const invites = [...session.partyInvites.values()].map((invite) => `
      <li class="players-request">
        <b style="--player:${escapeHtml(invite.from.colour)}">${escapeHtml(invite.from.shown)}</b> invites you to their party
        <button type="button" class="mini primary" data-action="party-accept" data-id="${invite.id}">Join</button>
        <button type="button" class="mini" data-action="party-deny" data-id="${invite.id}">No thanks</button>
      </li>`).join('');
    const party = session.party;
    if (!party) {
      return `<h3>Party</h3>
        ${invites ? `<ul class="players-list">${invites}</ul>` : ''}
        <p class="players-empty">Not in a party. Press <b>Party</b> next to someone — or type a name below — to start one:
          ${HAS_VOICE ? 'voice that reaches your party anywhere, ' : 'a chat and '}waypoints of your own, and teleporting together.</p>`;
    }
    const mine = session.you?.key;
    const leading = party.leader === mine;
    const remote = new Map(session.players().map((p) => [p.key, p]));
    const members = party.members.map((m) => {
      const p = remote.get(m.key);
      let where = m.online ? `on ${escapeHtml(BODIES[m.world]?.name ?? m.world)}` : 'offline';
      if (m.key === mine) where = 'you';
      else if (p && p.world === BOOT.world && p.now) where = formatDistance(haversine(me, p.now), units);
      // The leader is the one who goes: nobody's teleport brings them along.
      const buttons = m.key === mine
        ? leading ? '' : `<label class="players-tick"><input type="checkbox" data-together ${m.together ? 'checked' : ''}/> teleport with the party</label>`
        : leading
          // Only somebody who is on can be handed the party (the server's promote).
          ? `${m.online ? `<button type="button" class="mini" data-action="party-leader" data-name="${escapeHtml(m.handle)}">Make leader</button>` : ''}
             <button type="button" class="mini" data-action="party-kick" data-name="${escapeHtml(m.handle)}">Remove</button>`
          : '';
      return `<li style="--player:${escapeHtml(m.colour)}">
        <i class="players-dot"></i>
        <span class="players-name">${escapeHtml(m.shown)}${m.leader ? ' <em>leader</em>' : ''}${m.together && m.key !== mine ? ' <em>comes along</em>' : ''}</span>
        <span class="players-where">${where}</span>
        <span class="players-buttons">${buttons}</span>
      </li>`;
    }).join('');
    const invited = party.invited.map((w) => `<li class="players-invited"><span class="players-name">${escapeHtml(w.shown)}</span><span class="players-where">invited</span></li>`).join('');
    const marks = session.partyWaypoints().map((w) => `
      <li style="--player:${escapeHtml(w.colour)}">
        <i class="players-dot square"></i>
        <span class="players-name">${escapeHtml(w.name)}</span>
        <span class="players-where">${formatDistance(haversine(me, w), units)} · ${escapeHtml(w.by)}</span>
        <span class="players-buttons"><button type="button" class="mini" data-action="party-unmark" data-id="${w.id}">Remove</button></span>
      </li>`).join('');
    return `<h3>Party <span class="players-count">${party.members.length} of 8</span></h3>
      ${invites ? `<ul class="players-list">${invites}</ul>` : ''}
      <ul class="players-list party">${members}${invited}</ul>
      ${HAS_VOICE && (settings.get('voiceMode') === 'off' || !settings.get('partyVoice'))
        ? `<p class="players-note">A party talks over the radio: you hear each other anywhere, on any world.
          ${settings.get('voiceMode') === 'off' ? 'Your voice is off.' : 'Party voice is off.'}
          <button type="button" class="mini" data-action="voice-on">Turn it on</button></p>`
        : ''}
      <div class="players-actions">
        ${leading ? '<button type="button" class="mini" data-action="party-gather" title="Bring everyone who ticked \'teleport with the party\' to you">Gather the party</button>' : ''}
        <button type="button" class="mini" data-action="party-mark">Mark here for the party</button>
        <button type="button" class="mini" data-action="party-leave">Leave party</button>
      </div>
      ${marks ? `<h4>Party waypoints on ${escapeHtml(BODIES[BOOT.world].name)}</h4><ul class="players-list">${marks}</ul>` : ''}`;
  }

  /** Friends, and the requests either way. */
  renderFriends() {
    // A guest is nobody tomorrow, and friends are for keeps.
    if (this.session.isGuest) {
      return `<h3>Friends</h3>
        <p class="players-empty">Guests cannot keep friends. Online (<kbd>${escapeHtml(keybinds.labelFor('online'))}</kbd>) has how to sign in, and keeps what you have explored.</p>`;
    }
    const { friends, incoming, outgoing } = this.session.friends;
    const asking = incoming.map((w) => `
      <li class="players-request">
        <b style="--player:${escapeHtml(w.colour)}">${escapeHtml(w.shown)}</b> wants to be friends
        <button type="button" class="mini primary" data-action="friend-accept" data-name="${escapeHtml(w.handle)}">Accept</button>
        <button type="button" class="mini" data-action="friend-deny" data-name="${escapeHtml(w.handle)}">Deny</button>
      </li>`).join('');
    const rows = friends.slice().sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)).map((w) => `
      <li style="--player:${escapeHtml(w.colour)}" class="${w.online ? '' : 'offline'}">
        <i class="players-dot"></i>
        <span class="players-name">${escapeHtml(w.shown)}</span>
        <span class="players-where">${w.online ? `on ${escapeHtml(BODIES[w.world]?.name ?? w.world)}` : 'offline'}</span>
        <span class="players-buttons">
          ${w.online ? `<button type="button" class="mini" data-action="friend-tpa" data-name="${escapeHtml(w.handle)}">TPA</button>` : ''}
          ${w.online && !this.session.inParty(w) ? `<button type="button" class="mini" data-action="party-invite" data-name="${escapeHtml(w.handle)}">Party</button>` : ''}
          <button type="button" class="mini" data-action="friend-remove" data-name="${escapeHtml(w.handle)}">Remove</button>
        </span>
      </li>`).join('');
    const pending = outgoing.map((w) => `
      <li class="offline"><span class="players-name">${escapeHtml(w.shown)}</span><span class="players-where">asked</span>
        <span class="players-buttons"><button type="button" class="mini" data-action="friend-remove" data-name="${escapeHtml(w.handle)}">Take back</button></span></li>`).join('');
    const online = friends.filter((f) => f.online).length;
    return `<h3>Friends <span class="players-count">${online} of ${friends.length} online</span></h3>
      ${asking ? `<ul class="players-list">${asking}</ul>` : ''}
      ${rows || pending ? `<ul class="players-list friends">${rows}${pending}</ul>` : '<p class="players-empty">No friends yet: press <b>Friend</b> next to someone, or type a name below.</p>'}`;
  }
}

/**
 * The prompt for a teleport request: who, which way, a countdown, and the two
 * answers, with their keys — because with the pointer captured you cannot
 * click anything without letting go of the flight first.
 */
export class RequestPrompts {
  constructor(root, session) {
    this.session = session;
    this.element = document.createElement('div');
    this.element.className = 'tp-prompts';
    root.appendChild(this.element);
    this.element.addEventListener('click', (event) => {
      const button = event.target.closest('[data-answer]');
      if (!button) return;
      button.blur();
      this.answer({ kind: button.dataset.kind, id: Number(button.dataset.id) }, button.dataset.answer === 'yes');
    });
    for (const event of ['request', 'requestEnd', 'partyInvite', 'partyInviteEnd']) session.on(event, () => this.render());
    setInterval(() => this.render(), 250);
  }

  /** Teleport requests and party invitations, newest first. */
  pending() {
    const requests = [...this.session.requests.values()].map((r) => ({ kind: 'tp', ...r }));
    const invites = [...this.session.partyInvites.values()].map((r) => ({ kind: 'party', ...r }));
    return [...requests, ...invites].sort((a, b) => b.at - a.at);
  }

  answer(item, accept) {
    if (item.kind === 'party') this.session.answerParty(item.id, accept);
    else this.session.answer(item.id, accept);
  }

  /** Answer the newest request or invitation from the keyboard. */
  answerNewest(accept) {
    const newest = this.pending()[0];
    if (!newest) return false;
    this.answer(newest, accept);
    return true;
  }

  /**
   * Built when the set of requests changes, and only the countdown touched in
   * between: rebuilding four times a second replaced the buttons under the
   * pointer, so a click could land on one that no longer existed.
   */
  render() {
    const items = this.pending().slice(0, 3);
    const key = items.map((r) => `${r.kind}:${r.id}`).join(',');
    if (key !== this.built) {
      this.built = key;
      const yes = escapeHtml(keybinds.labelFor('acceptRequest'));
      const no = escapeHtml(keybinds.labelFor('denyRequest'));
      this.element.innerHTML = items.map((r, i) => {
        const text = r.kind === 'party'
          ? 'invites you to their party'
          : r.kind === 'tpa' ? 'wants to teleport to you' : 'wants you to teleport to them';
        const elsewhere = r.from.world && r.from.world !== BOOT.world
          ? `<em>from ${escapeHtml(BODIES[r.from.world]?.name ?? r.from.world)}</em>` : '';
        return `
        <div class="tp-prompt${r.kind === 'party' ? ' party' : ''}" data-prompt="${r.kind}:${r.id}" style="--player:${escapeHtml(r.from.colour)}">
          <div class="tp-text"><b>${escapeHtml(r.from.shown)}</b> ${text} ${elsewhere}</div>
          <div class="tp-bar"><i></i></div>
          <div class="tp-buttons">
            <button type="button" class="primary" data-answer="yes" data-kind="${r.kind}" data-id="${r.id}">${r.kind === 'party' ? 'Join' : 'Accept'}${i === 0 ? ` <kbd>${yes}</kbd>` : ''}</button>
            <button type="button" data-answer="no" data-kind="${r.kind}" data-id="${r.id}">${r.kind === 'party' ? 'No thanks' : 'Deny'}${i === 0 ? ` <kbd>${no}</kbd>` : ''}</button>
            <span class="tp-left"></span>
          </div>
        </div>`;
      }).join('');
    }
    for (const r of items) {
      const node = this.element.querySelector(`[data-prompt="${r.kind}:${r.id}"]`);
      if (!node) continue;
      const total = (r.expiresIn ?? TPA_TIMEOUT_S) * 1000;
      const left = Math.max(0, total - (performance.now() - r.at));
      node.querySelector('.tp-bar i').style.width = `${((left / total) * 100).toFixed(1)}%`;
      const seconds = `${Math.ceil(left / 1000)}s`;
      const label = node.querySelector('.tp-left');
      if (label.textContent !== seconds) label.textContent = seconds;
    }
  }
}

/**
 * A name for a party waypoint, asked for - every one marked from the panel or
 * the map was "<you>'s mark". Empty, or cancelled, it is still that.
 */
export function askMarkName() {
  try {
    const name = globalThis.prompt?.('Name this party waypoint (or leave it blank):', '');
    return typeof name === 'string' ? name.trim().slice(0, 40) : '';
  } catch {
    return '';
  }
}
