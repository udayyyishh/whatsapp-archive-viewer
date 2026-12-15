/**
 * Keyword search UI controller (backed by Web Worker) and Year/Month/Date Jump modal.
 */

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export class SearchController {
  constructor({
    barEl,
    inputEl,
    countEl,
    prevBtn,
    nextBtn,
    closeBtn,
    toggleBtn,
    worker,
    onQueryChange,
    onJumpToIndex,
  }) {
    this.barEl = barEl;
    this.inputEl = inputEl;
    this.countEl = countEl;
    this.prevBtn = prevBtn;
    this.nextBtn = nextBtn;
    this.closeBtn = closeBtn;
    this.toggleBtn = toggleBtn;
    this.worker = worker;
    this.onQueryChange = onQueryChange;
    this.onJumpToIndex = onJumpToIndex;

    this.requestId = 0;
    this.matches = [];
    this.cursor = -1;
    this.debounceTimer = null;

    this.toggleBtn.addEventListener("click", () => {
      if (this.barEl.classList.contains("hidden")) {
        this.open();
      } else {
        this.close();
      }
    });

    this.closeBtn.addEventListener("click", () => this.close());

    this.inputEl.addEventListener("input", () => {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => this._runSearch(), 140);
    });

    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (e.shiftKey) {
          this.step(-1);
        } else {
          this.step(1);
        }
      } else if (e.key === "Escape") {
        this.close();
      }
    });

    this.prevBtn.addEventListener("click", () => this.step(-1));
    this.nextBtn.addEventListener("click", () => this.step(1));
  }

  open() {
    this.barEl.classList.remove("hidden");
    this.inputEl.focus();
    this.inputEl.select();
  }

  close() {
    this.barEl.classList.add("hidden");
    this.inputEl.value = "";
    this.matches = [];
    this.cursor = -1;
    this._updateCounter();
    this.onQueryChange("");
  }

  reset() {
    this.matches = [];
    this.cursor = -1;
    this.inputEl.value = "";
    this.barEl.classList.add("hidden");
    this._updateCounter();
  }

  _runSearch() {
    const query = this.inputEl.value.trim();
    this.requestId += 1;
    this.onQueryChange(query);

    if (!query) {
      this.matches = [];
      this.cursor = -1;
      this._updateCounter();
      return;
    }

    this.worker.postMessage({
      type: "SEARCH",
      payload: { query, requestId: this.requestId },
    });
  }

  handleWorkerResults({ requestId, query, matches }) {
    if (requestId !== this.requestId) return;
    this.matches = matches || [];
    if (this.matches.length > 0) {
      this.cursor = this.matches.length - 1;
      this.onJumpToIndex(this.matches[this.cursor]);
    } else {
      this.cursor = -1;
    }
    this._updateCounter();
  }

  step(delta) {
    if (!this.matches.length) return;
    this.cursor = (this.cursor + delta + this.matches.length) % this.matches.length;
    this._updateCounter();
    this.onJumpToIndex(this.matches[this.cursor]);
  }

  _updateCounter() {
    const total = this.matches.length;
    if (total === 0) {
      this.countEl.textContent = this.inputEl.value.trim() ? "0 / 0" : "";
      this.prevBtn.disabled = true;
      this.nextBtn.disabled = true;
      return;
    }
    this.countEl.textContent = `${this.cursor + 1} / ${total}`;
    this.prevBtn.disabled = total <= 1;
    this.nextBtn.disabled = total <= 1;
  }
}

export class DateJumpController {
  constructor({
    modalEl,
    openBtn,
    closeBtn,
    cancelBtn,
    goBtn,
    yearEl,
    monthEl,
    dayEl,
    nativeDateEl,
    onJumpToIndex,
  }) {
    this.modalEl = modalEl;
    this.yearEl = yearEl;
    this.monthEl = monthEl;
    this.dayEl = dayEl;
    this.nativeDateEl = nativeDateEl;
    this.onJumpToIndex = onJumpToIndex;

    this.dateIndex = {};
    this.sortedDates = [];
    this.tree = new Map(); // year -> Map(month -> string[] days)

    openBtn.addEventListener("click", () => this.open());
    closeBtn.addEventListener("click", () => this.close());
    cancelBtn.addEventListener("click", () => this.close());
    modalEl.addEventListener("click", (e) => {
      if (e.target === modalEl) this.close();
    });

    yearEl.addEventListener("change", () => this._populateMonths());
    monthEl.addEventListener("change", () => this._populateDays());
    dayEl.addEventListener("change", () => this._syncNativeInput());
    nativeDateEl.addEventListener("change", () => this._syncDropdownsFromNative());

    goBtn.addEventListener("click", () => {
      const target = this.nativeDateEl.value || this._selectedDropdownDate();
      const idx = this.resolveNearestIndex(target);
      if (idx !== -1) {
        this.onJumpToIndex(idx);
      }
      this.close();
    });
  }

  setDateIndex(dateIndex) {
    this.dateIndex = dateIndex || {};
    this.sortedDates = Object.keys(this.dateIndex).sort();
    this.tree.clear();

    for (const dateKey of this.sortedDates) {
      const [y, m, d] = dateKey.split("-");
      if (!this.tree.has(y)) this.tree.set(y, new Map());
      const months = this.tree.get(y);
      if (!months.has(m)) months.set(m, []);
      months.get(m).push(d);
    }

    if (this.sortedDates.length > 0) {
      this.nativeDateEl.min = this.sortedDates[0];
      this.nativeDateEl.max = this.sortedDates[this.sortedDates.length - 1];
    }
    this._populateYears();
  }

  open() {
    if (!this.sortedDates.length) return;
    this.modalEl.classList.remove("hidden");
  }

  close() {
    this.modalEl.classList.add("hidden");
  }

  _populateYears() {
    this.yearEl.innerHTML = "";
    const years = Array.from(this.tree.keys()).sort();
    for (const y of years) {
      const opt = document.createElement("option");
      opt.value = y;
      opt.textContent = y;
      this.yearEl.appendChild(opt);
    }
    if (years.length > 0) {
      this.yearEl.value = years[years.length - 1];
      this._populateMonths();
    }
  }

  _populateMonths() {
    this.monthEl.innerHTML = "";
    const monthsMap = this.tree.get(this.yearEl.value);
    if (!monthsMap) return;
    const months = Array.from(monthsMap.keys()).sort();
    for (const m of months) {
      const opt = document.createElement("option");
      opt.value = m;
      opt.textContent = MONTH_NAMES[Number(m) - 1] || m;
      this.monthEl.appendChild(opt);
    }
    if (months.length > 0) {
      this.monthEl.value = months[months.length - 1];
      this._populateDays();
    }
  }

  _populateDays() {
    this.dayEl.innerHTML = "";
    const monthsMap = this.tree.get(this.yearEl.value);
    const days = monthsMap ? monthsMap.get(this.monthEl.value) || [] : [];
    for (const d of days) {
      const opt = document.createElement("option");
      opt.value = d;
      opt.textContent = String(Number(d));
      this.dayEl.appendChild(opt);
    }
    if (days.length > 0) {
      this.dayEl.value = days[days.length - 1];
      this._syncNativeInput();
    }
  }

  _selectedDropdownDate() {
    if (!this.yearEl.value || !this.monthEl.value || !this.dayEl.value) return "";
    return `${this.yearEl.value}-${this.monthEl.value}-${this.dayEl.value}`;
  }

  _syncNativeInput() {
    const val = this._selectedDropdownDate();
    if (val) this.nativeDateEl.value = val;
  }

  _syncDropdownsFromNative() {
    const val = this.nativeDateEl.value;
    if (!val || !this.sortedDates.length) return;
    const nearest = this._nearestDateKey(val);
    if (!nearest) return;
    const [y, m, d] = nearest.split("-");
    if (this.tree.has(y)) {
      this.yearEl.value = y;
      this._populateMonths();
      if (this.tree.get(y).has(m)) {
        this.monthEl.value = m;
        this._populateDays();
        this.dayEl.value = d;
        this.nativeDateEl.value = val;
      }
    }
  }

  _nearestDateKey(targetDate) {
    if (!this.sortedDates.length) return null;
    if (this.dateIndex[targetDate] !== undefined) return targetDate;

    let lo = 0;
    let hi = this.sortedDates.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sortedDates[mid] < targetDate) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (lo >= this.sortedDates.length) return this.sortedDates[this.sortedDates.length - 1];
    return this.sortedDates[lo];
  }

  resolveNearestIndex(targetDate) {
    const key = this._nearestDateKey(targetDate);
    return key ? this.dateIndex[key] : -1;
  }
}
