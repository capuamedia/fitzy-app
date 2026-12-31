/**
 * System states: no connection, and something went wrong.
 *
 *   import { showState } from '/assets/states.js';
 *   showState(container, 'network', { onRetry: load });
 *   showState(container, 'error', { phone: settings.support_phone });
 *
 * Replaces the container's contents. Needs /assets/states.css.
 */

// The same number as legal/terms.html. Only used when the API that would
// have supplied the setting is the thing that failed.
const FALLBACK_PHONE = '+18056303805';

/** '+18056303805' -> '(805) 630-3805' */
export function readablePhone(e164) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 ?? '');
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
}

const COPY = {
  network: {
    title: "We can't connect",
    body: 'Check your signal and try again.',
  },
  error: {
    title: 'Something went wrong',
    body: "That's on our end, not yours. Call or text us and we'll sort it out.",
  },
};

export function showState(container, kind, { onRetry, phone, body } = {}) {
  const copy = COPY[kind] ?? COPY.error;
  const make = (tag, cls, text) => {
    const n = document.createElement(tag);
    n.className = cls;
    n.textContent = text;
    return n;
  };

  const state = make('div', 'state', '');
  state.setAttribute('role', 'alert');
  const mark = make('div', 'state__mark', '!');
  mark.setAttribute('aria-hidden', 'true');

  let action;
  if (kind === 'network') {
    action = make('button', 'btn btn--primary state__action', 'Try again');
    action.type = 'button';
    action.addEventListener('click', () => (onRetry ? onRetry() : location.reload()));
  } else {
    const number = phone || FALLBACK_PHONE;
    action = make('a', 'btn btn--primary state__action', `Call ${readablePhone(number)}`);
    action.href = `tel:${number}`;
  }

  state.append(mark, make('h1', 'state__title', copy.title),
    make('p', 'state__body', body ?? copy.body), action);
  container.replaceChildren(state);
}
