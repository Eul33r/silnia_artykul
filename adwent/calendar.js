import { supabase } from './js/supabase.js';
import { requireAuth, logout } from './js/auth.js';

const grid = document.querySelector('#calendarGrid');
const statusMessage = document.querySelector('#statusMessage');
const userName = document.querySelector('#userName');
const logoutButton = document.querySelector('#logoutButton');
const progressLabel = document.querySelector('#progressLabel');
const progressFill = document.querySelector('#progressFill');
const progressBar = document.querySelector('#progressBar');
const pointsLabel = document.querySelector('#pointsLabel');
const editionLabel = document.querySelector('#editionLabel');

const dialog = document.querySelector('#dayDialog');
const dialogClose = document.querySelector('#dialogClose');
const dialogTitle = document.querySelector('#dialogTitle');
const dialogDescription = document.querySelector('#dialogDescription');
const dialogMeta = document.querySelector('#dialogMeta');
const taskContent = document.querySelector('#taskContent');
const taskContentError = document.querySelector('#taskContentError');
const answerForm = document.querySelector('#answerForm');
const answerFields = document.querySelector('#answerFields');
const answerStatus = document.querySelector('#answerStatus');
const submitAnswers = document.querySelector('#submitAnswers');

let calendarDays = [];
let contentRender = Promise.resolve();
let contentRequest = 0;
let currentDay = null;
let submitting = false;
let serverTimeOffset = 0;
let calendarRefreshInProgress = false;
let nextUnlockRefreshAt = 0;

logoutButton.addEventListener('click', logout);
dialogClose.addEventListener('click', () => dialog.close());

dialog.addEventListener('click', (event) => {
  if (event.target === dialog) dialog.close();
});

function setStatus(message, isError = false) {
  statusMessage.textContent = message;
  statusMessage.classList.toggle('is-error', isError);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;',
  })[char]);
}

function formatCountdown(milliseconds) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const clock = [hours, minutes, seconds]
    .map(value => String(value).padStart(2, '0'))
    .join(':');

  return days ? `${days}d ${clock}` : clock;
}

function refreshCalendarForUnlock() {
  if (calendarRefreshInProgress || Date.now() < nextUnlockRefreshAt) return;

  calendarRefreshInProgress = true;
  nextUnlockRefreshAt = Date.now() + 15000;

  supabase.functions.invoke('get-calendar-ts').then(({ data, error }) => {
    if (error) throw error;
    if (!data || !Array.isArray(data.days)) {
      throw new Error('Backend zwrócił nieoczekiwany format danych.');
    }

    const serverTime = Date.parse(data.server_time);
    if (Number.isFinite(serverTime)) serverTimeOffset = serverTime - Date.now();
    calendarDays = data.days;
    renderCalendar(calendarDays);
    setStatus('');
  }).catch((error) => {
    console.error('Błąd odświeżania kalendarza po odblokowaniu:', error);
    setStatus('Nie udało się odświeżyć kalendarza po odblokowaniu. Spróbuj odświeżyć stronę.', true);
  }).finally(() => {
    calendarRefreshInProgress = false;
  });
}

function updateCountdowns() {
  const now = Date.now() + serverTimeOffset;

  for (const timer of grid.querySelectorAll('[data-unlock-at]')) {
    const unlockAt = Date.parse(timer.dataset.unlockAt);
    if (!Number.isFinite(unlockAt)) continue;

    const remaining = unlockAt - now;
    const card = timer.closest('.day-card');
    if (remaining <= 0) {
      timer.textContent = 'Odblokowanie…';
      timer.setAttribute('aria-label', 'Odblokowanie zadania');
      if (card) card.setAttribute('aria-label', `Dzień ${card.dataset.dayNumber}, odblokowywanie`);
      refreshCalendarForUnlock();
      continue;
    }

    const countdown = formatCountdown(remaining);
    timer.textContent = countdown;
    timer.setAttribute('aria-label', `Odblokuje się za ${countdown}`);
    if (card) {
      card.setAttribute('aria-label', `Dzień ${card.dataset.dayNumber}, zamknięte. Odblokuje się za ${countdown}`);
    }
  }
}

function renderCalendar(days) {
  grid.innerHTML = '';

  const completedCount = days.filter(day => day.progress?.is_completed).length;
  const totalPoints = days.reduce((sum, day) => sum + (Number(day.progress?.best_points) || 0), 0);

  progressLabel.textContent = `${completedCount} / 24 ukończone`;
  progressFill.style.width = `${Math.min(100, (completedCount / 24) * 100)}%`;
  progressBar.setAttribute('aria-valuenow', String(completedCount));
  pointsLabel.textContent = `⭐ ${totalPoints} punktów`;

  for (const day of days) {
    const isOpen = day.is_open === true;
    const isDone = day.progress?.is_completed === true;
    const stateClass = isDone ? 'day-card--done' : isOpen ? 'day-card--open' : 'day-card--locked';
    const stateText = isDone ? 'Ukończone' : isOpen ? 'Otwarte' : 'Zamknięte';
    const symbol = isDone ? '✓' : isOpen ? '✧' : '⌑';
    const title = isOpen && day.title ? `<span class="day-card__title">${escapeHtml(day.title)}</span>` : '';
    const unlockAt = !isOpen && typeof day.unlock_at === 'string' &&
      Number.isFinite(Date.parse(day.unlock_at)) ? day.unlock_at : null;

    const card = document.createElement(isOpen ? 'button' : 'div');
    card.className = `day-card ${stateClass}`;
    card.dataset.dayNumber = String(day.day_number);
    if (unlockAt) card.dataset.unlockAt = unlockAt;
    if (isOpen) {
      card.type = 'button';
      card.setAttribute('aria-label', `Dzień ${day.day_number}, ${stateText}. Otwórz szczegóły.`);
      card.addEventListener('click', () => showDay(day));
    } else {
      card.setAttribute('aria-label', `Dzień ${day.day_number}, zamknięte`);
      card.setAttribute('aria-disabled', 'true');
    }

    card.innerHTML = `
      ${unlockAt ? `<span class="day-card__countdown-label">ODKRYCIE ZA</span><span class="day-card__countdown" data-unlock-at="${escapeHtml(unlockAt)}"></span>` : ''}
      <span class="day-card__symbol" aria-hidden="true">${symbol}</span>
      <span class="day-card__number">${day.day_number}</span>
      <span class="day-card__state">${stateText}</span>
      ${title}
    `;
    grid.append(card);
  }

  updateCountdowns();
}

function showDay(day) {
  const request = ++contentRequest;
  currentDay = day;
  dialogTitle.textContent = day.title || `Dzień ${day.day_number}`;
  dialogDescription.textContent = day.progress?.is_completed
    ? 'Gratulacje! To wyzwanie masz już ukończone.'
    : 'To okienko jest już odblokowane. Możesz przystąpić do matematycznego wyzwania.';
  dialogMeta.innerHTML = '';

  const details = [];
  if (day.category) details.push(day.category);
  if (day.difficulty) details.push(`Poziom trudności: ${day.difficulty}/5`);
  if (day.points) details.push(`${day.points} pkt`);

  for (const detail of details) {
    const pill = document.createElement('span');
    pill.className = 'meta-pill';
    pill.textContent = detail;
    dialogMeta.append(pill);
  }

  taskContent.hidden = true;
  taskContentError.textContent = '';
  setupAnswerForm(day);
  dialog.showModal();

  contentRender = contentRender.then(async () => {
    if (request !== contentRequest) return;

    const mathJax = window.MathJax;
    if (mathJax?.typesetClear) mathJax.typesetClear([taskContent]);
    taskContent.replaceChildren();

    const content = day.content?.prompt ?? day.content?.text;
    if (typeof content !== 'string' || !content.trim()) {
      taskContentError.textContent = 'Treść zadania jest niedostępna.';
      return;
    }

    if (!window.DOMPurify?.isSupported) {
      console.error('Nie udało się załadować biblioteki DOMPurify.');
      taskContentError.textContent = 'Nie udało się bezpiecznie wyświetlić treści zadania. Odśwież stronę.';
      return;
    }

    taskContent.innerHTML = window.DOMPurify.sanitize(content, {
      USE_PROFILES: { html: true }
    });
    taskContent.hidden = false;

    if (!mathJax?.startup?.promise) {
      console.error('Nie udało się załadować biblioteki MathJax.');
      taskContentError.textContent = 'Nie udało się wyświetlić wzorów matematycznych. Odśwież stronę.';
      return;
    }

    await mathJax.startup.promise;
    if (!mathJax.typesetPromise) {
      throw new Error('MathJax nie udostępnia funkcji renderowania.');
    }
    await mathJax.typesetPromise([taskContent]);
  }).catch((error) => {
    console.error('Błąd wyświetlania treści zadania:', error);
    if (request === contentRequest) {
      taskContentError.textContent = 'Nie udało się wyświetlić treści lub wzorów zadania. Odśwież stronę.';
    }
  });
}

function setupAnswerForm(day) {
  answerFields.replaceChildren();
  answerStatus.textContent = '';
  answerStatus.classList.remove('is-error');
  answerForm.hidden = true;
  submitAnswers.disabled = submitting;
  if (day.answer_type !== 'numeric' || !day.task_id ||
      !Array.isArray(day.answer_points) || day.answer_points.length < 1 ||
      day.answer_points.length > 3) {
    answerStatus.textContent = 'Formularz odpowiedzi nie jest dostępny dla tego zadania.';
    answerStatus.classList.add('is-error');
    answerForm.hidden = false;
    submitAnswers.disabled = true;
    return;
  }

  day.answer_points.forEach((points, index) => {
    const field = document.createElement('div');
    field.className = 'answer-field';
    const label = document.createElement('label');
    const input = document.createElement('input');
    const result = document.createElement('span');
    input.id = `answer-${index}`;
    input.type = 'text';
    input.inputMode = 'decimal';
    input.required = true;
    input.autocomplete = 'off';
    label.htmlFor = input.id;
    label.textContent = `${day.answer_points.length === 1 ? 'Odpowiedź' : `Podpunkt ${'abc'[index]})`} (${points} pkt)`;
    result.className = 'answer-field__result';
    result.id = `answer-result-${index}`;
    input.setAttribute('aria-describedby', result.id);
    result.textContent = day.progress?.correct_parts?.[index] ? 'Wcześniej zaliczono.' : '';
    field.append(label, input, result);
    answerFields.append(field);
  });
  answerForm.hidden = false;
}

answerForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submitting || !currentDay) return;
  const day = currentDay;
  const request = contentRequest;
  const inputs = [...answerFields.querySelectorAll('input')];
  const answers = inputs.map((input) => {
    const value = input.value.trim();
    return /^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:e[+-]?\d+)?$/i.test(value)
      ? Number(value.replace(',', '.')) : NaN;
  });
  if (answers.length !== day.answer_points.length || answers.some(value => !Number.isFinite(value))) {
    answerStatus.textContent = 'Wpisz liczbę w każdym polu odpowiedzi.';
    answerStatus.classList.add('is-error');
    return;
  }

  submitting = true;
  submitAnswers.disabled = true;
  answerStatus.classList.remove('is-error');
  answerStatus.textContent = 'Sprawdzanie odpowiedzi…';
  try {
    const { data, error } = await supabase.functions.invoke('submit-answers', {
      body: { task_id: day.task_id, answers }
    });
    if (error) throw error;
    if (!data || !Array.isArray(data.correct) || !Array.isArray(data.correct_parts) ||
        data.correct.length !== answers.length || data.correct_parts.length !== answers.length ||
        data.correct.some(value => typeof value !== 'boolean') ||
        data.correct_parts.some(value => typeof value !== 'boolean') ||
        typeof data.is_completed !== 'boolean' || !Number.isInteger(data.best_points) ||
        !Number.isInteger(data.attempts_count)) {
      throw new Error('Nieoczekiwany format wyniku.');
    }

    day.progress = {
      attempts_count: data.attempts_count,
      is_completed: data.is_completed,
      best_points: data.best_points,
      completed_at: data.completed_at,
      correct_parts: data.correct_parts
    };
    renderCalendar(calendarDays);
    if (request === contentRequest && dialog.open) {
      answerFields.querySelectorAll('.answer-field__result').forEach((result, index) => {
        result.textContent = data.correct[index]
          ? 'Poprawna odpowiedź — zaliczono.'
          : data.correct_parts[index] ? 'Niepoprawna odpowiedź — podpunkt zaliczony wcześniej.' : 'Niepoprawna odpowiedź.';
      });
      answerStatus.textContent = `${data.is_completed ? 'Zadanie ukończone. ' : ''}Zdobyte punkty: ${data.best_points} / ${day.points}.`;
      if (data.is_completed) dialogDescription.textContent = 'Gratulacje! To wyzwanie masz już ukończone.';
    }
  } catch (error) {
    console.error('Błąd sprawdzania odpowiedzi:', error);
    if (request === contentRequest && dialog.open) {
      answerStatus.textContent = 'Nie udało się sprawdzić odpowiedzi. Spróbuj ponownie.';
      answerStatus.classList.add('is-error');
    }
  } finally {
    submitting = false;
    if (currentDay?.answer_type === 'numeric' && currentDay.task_id && answerFields.children.length) {
      submitAnswers.disabled = false;
    }
  }
});

async function loadCalendar() {
  setStatus('Pobieranie kalendarza…');

  const account = await requireAuth();
  if (!account) return;

  userName.textContent = account.profile.display_name || account.user.email || 'Użytkownik';

  const { data, error } = await supabase.functions.invoke('get-calendar-ts');

  if (error) {
    console.error('Błąd get-calendar-ts:', error);
    setStatus(`Nie udało się pobrać kalendarza: ${error.message}`, true);
    return;
  }

  if (!data || !Array.isArray(data.days)) {
    console.error('Nieoczekiwany format odpowiedzi:', data);
    setStatus('Backend zwrócił nieoczekiwany format danych.', true);
    return;
  }

  calendarDays = data.days;
  const serverTime = Date.parse(data.server_time);
  if (Number.isFinite(serverTime)) serverTimeOffset = serverTime - Date.now();
  if (data.edition?.year) editionLabel.textContent = `Edycja ${data.edition.year}`;

  renderCalendar(calendarDays);
  setStatus('');
}

loadCalendar().catch((error) => {
  console.error('Błąd inicjalizacji kalendarza:', error);
  setStatus('Wystąpił nieoczekiwany błąd podczas ładowania kalendarza.', true);
});

window.setInterval(updateCountdowns, 1000);
