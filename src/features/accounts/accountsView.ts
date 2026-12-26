import { ACCOUNT_TYPES } from '@/config/constants';
import { today } from '@/core/utils/date';
import {
  escapeHtml,
  formatINR,
  generateUuid,
  parseINRToPaise,
} from '@/core/utils/format';
import {
  appendAudit,
  getOperatingAccountBalance,
  getRawAccountBalance,
  postTransaction,
} from '@/domain/ledger';
import { commitMutation, notify, store, triggerRender } from '@/state/store';
import { askModal } from '@/ui/components/modal';
import { qs, qsa } from '@/ui/helpers/dom';
import { getPageSlice, renderPagination } from '@/ui/components/pagination';

export function renderAccountsView(): string {
  const { state, accountsFilter } = store;
  const q = accountsFilter.q.toLowerCase();
  const status = accountsFilter.status;

  const filteredAccounts = state.accounts.filter((a) => {
    const matchesQ = !q || a.name.toLowerCase().includes(q) || a.type.toLowerCase().includes(q);
    const matchesStatus = !status || a.status === status;
    return matchesQ && matchesStatus;
  });

  const slice = getPageSlice(filteredAccounts.length, accountsFilter.page, accountsFilter.size);
  accountsFilter.page = slice.page;

  return `
    <h2>Accounts</h2>
    <div class="card noprint">
      <div class="fg" style="grid-template-columns: 1fr auto auto; gap: 8px; align-items: end;">
        <div><label>Search</label><input id="acc-q" value="${escapeHtml(accountsFilter.q)}" placeholder="Name or type"></div>
        <div><label>Status</label><select id="acc-status"><option value="">All</option><option value="active" ${status === 'active' ? 'selected' : ''}>Active</option><option value="closed" ${status === 'closed' ? 'selected' : ''}>Closed</option></select></div>
      </div>
    </div>
    ${filteredAccounts.slice(slice.start, slice.end)
      .map(
        (a) => `
      <div class="card">
        <div class="row" style="border:0">
          <div>
            <b>${escapeHtml(a.name)}</b><br>
            <span class="k">${escapeHtml(a.type)} · opened ${formatINR(a.open)} · ${a.status}</span>
          </div>
          <div class="a num">
            ${formatINR(getOperatingAccountBalance(a, state.tx))}<br>
            <button type="button" class="b g sm" data-recon="${escapeHtml(a.id)}">Reconcile</button>
          </div>
        </div>
      </div>`
      )
      .join('') || '<p class="k">No accounts match.</p>'}
    ${renderPagination('acc', slice, accountsFilter.size)}
    <div class="card">
      <h2>New account</h2>
      <label>Name</label>
      <input id="an">
      <label>Type</label>
      <select id="at">
        ${ACCOUNT_TYPES.map((t) => `<option>${escapeHtml(t)}</option>`).join('')}
      </select>
      <label>Opening balance (₹)</label>
      <input id="ao" inputmode="decimal" value="0">
      <button type="button" class="b" id="create-acc-btn">Create account</button>
      <p class="k">Balances come only from the opening balance plus posted entries; they can't be edited. Owner investment and withdrawals are excluded from these balances.</p>
    </div>
  `;
}

export function bindAccountsView(root: HTMLElement): void {
  qsa<HTMLButtonElement>('[data-recon]', root).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const accountId = btn.dataset.recon;
      const acct = store.state.accounts.find((x) => x.id === accountId);
      if (!acct || !store.user) return;

      const sysBalance = getRawAccountBalance(acct, store.state.tx);
      const countRes = await askModal(
        `Reconcile ${acct.name}`,
        [{ label: 'Actual balance (₹)', type: 'text', placeholder: '0.00' }],
        {
          ok: 'Next',
          note: `System shows ${formatINR(sysBalance)}`,
        }
      );
      if (!Array.isArray(countRes)) return;

      const rawActual = countRes[0].trim();
      if (!rawActual) return;
      const actualPaise = rawActual === '0' ? 0 : parseINRToPaise(rawActual);
      const diff = actualPaise - sysBalance;
      let reason = '';
      if (diff) {
        const reasonRes = await askModal(
          'Reconciliation difference',
          [
            {
              label: 'Reason for adjustment (optional)',
              type: 'text',
              placeholder: 'Leave blank to record without adjusting',
            },
          ],
          {
            ok: 'Record reconciliation',
            note: `Difference of ${formatINR(diff)} found.`,
          }
        );
        if (!Array.isArray(reasonRes)) return;
        reason = reasonRes[0].trim();
      }

      commitMutation(() => {
        if (!store.user) return;
        store.state.recon.push({
          ts: new Date().toISOString(),
          acc: acct.id,
          sys: sysBalance,
          act: actualPaise,
          diff,
          by: store.user.id,
          notes: reason,
        });
        appendAudit(
          store.state,
          store.user.id,
          'reconcile',
          acct.id,
          { sys: sysBalance },
          { act: actualPaise, diff },
          reason
        );
        if (diff && reason) {
          const tx = postTransaction(store.state, store.user.id, {
            key: generateUuid(),
            type: 'adjust',
            amount: (Math.abs(diff) / 100).toFixed(2),
            date: today(),
            dst: acct.id,
            notes: reason,
            desc: 'Reconciliation adjustment',
          });
          tx.led = [[acct.id, diff]];
        }
      });

      triggerRender();
    });
  });

  qs('#create-acc-btn', root)?.addEventListener('click', () => {
    const name = (qs<HTMLInputElement>('#an', root)?.value ?? '').trim();
    if (!name) {
      notify('Account name is required.', true);
      return;
    }
    const openVal = qs<HTMLInputElement>('#ao', root)?.value ?? '0';
    const openPaise = openVal === '0' ? 0 : parseINRToPaise(openVal);
    const type = qs<HTMLSelectElement>('#at', root)?.value ?? 'Cash';

    commitMutation(() => {
      const acct = {
        id: `A${store.state.aid++}`,
        name,
        type,
        open: openPaise,
        status: 'active' as const,
        created: today(),
      };
      store.state.accounts.push(acct);
      if (store.user) {
        appendAudit(store.state, store.user.id, 'account', acct.id, null, {
          name,
          open: openPaise,
        });
      }
    });

    triggerRender();
  });

  qs<HTMLInputElement>('#acc-q', root)?.addEventListener('change', (e) => {
    store.accountsFilter.q = (e.target as HTMLInputElement).value;
    store.accountsFilter.page = 1;
    triggerRender();
  });

  qs<HTMLSelectElement>('#acc-status', root)?.addEventListener('change', (e) => {
    store.accountsFilter.status = (e.target as HTMLSelectElement).value;
    store.accountsFilter.page = 1;
    triggerRender();
  });

  qs<HTMLElement>('[data-pager="acc"]', root)?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('button[data-page]') as HTMLButtonElement | null;
    if (!btn || btn.hasAttribute('disabled')) return;
    const page = Number(btn.dataset.page);
    if (Number.isFinite(page)) {
      store.accountsFilter.page = page;
      triggerRender();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });

  qs<HTMLSelectElement>('[data-pager="acc"] .pager-size', root)?.addEventListener('change', (e) => {
    store.accountsFilter.size = Number((e.target as HTMLSelectElement).value);
    store.accountsFilter.page = 1;
    triggerRender();
  });
}
