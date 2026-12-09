// Searchable notebook picker utility for popup and bulk import app
// Dual-environment UMD-style export (Browser, Node.js)

const NotebookPicker = {
  // Pure, non-mutating filter for notebook lists
  filterNotebooks(notebooks, query) {
    const list = Array.isArray(notebooks) ? notebooks : [];
    const trimmed = typeof query === 'string' ? query.trim().toLowerCase() : '';
    if (!trimmed) {
      return list.slice();
    }

    const tokens = trimmed.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      return list.slice();
    }

    return list.filter(nb => {
      if (!nb) return false;
      const haystack = `${nb.emoji || ''} ${nb.name || ''}`.toLowerCase();
      return tokens.every(token => haystack.includes(token));
    });
  },

  // Attach live search filtering to an existing <select> element
  attachSearchablePicker({
    searchInput,
    clearBtn = null,
    selectEl,
    countHintEl = null,
    getNotebooks,
    formatOption,
    onSelect,
    emptyText
  } = {}) {
    if (!searchInput || !selectEl || typeof getNotebooks !== 'function') {
      return {
        refresh() {},
        clear() {}
      };
    }

    const resolveEmptyText = () =>
      typeof emptyText === 'function' ? emptyText() : emptyText || 'No matching notebooks';

    const updateClearVisibility = () => {
      if (clearBtn) {
        clearBtn.classList.toggle('hidden', !searchInput.value);
      }
    };

    const render = (preferredId) => {
      const all = getNotebooks() || [];
      const query = searchInput.value || '';
      const filtered = this.filterNotebooks(all, query);
      const prevValue = preferredId !== undefined ? preferredId : selectEl.value;

      updateClearVisibility();

      if (countHintEl) {
        if (query.trim() && all.length > 0) {
          countHintEl.textContent = `${filtered.length} / ${all.length}`;
          countHintEl.classList.remove('hidden');
        } else {
          countHintEl.textContent = '';
          countHintEl.classList.add('hidden');
        }
      }

      if (all.length === 0) {
        return;
      }

      selectEl.textContent = '';

      if (filtered.length === 0) {
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = resolveEmptyText();
        selectEl.appendChild(emptyOpt);
        if (typeof onSelect === 'function') {
          onSelect('');
        }
        return;
      }

      let matchedPrev = false;
      filtered.forEach(nb => {
        const option = document.createElement('option');
        option.value = nb.id;
        option.textContent =
          typeof formatOption === 'function'
            ? formatOption(nb)
            : `${nb.emoji || '📔'} ${nb.name || ''}`;
        if (nb.id === prevValue) {
          option.selected = true;
          matchedPrev = true;
        }
        selectEl.appendChild(option);
      });

      if (!matchedPrev && filtered.length > 0) {
        selectEl.value = filtered[0].id;
      }

      if (typeof onSelect === 'function') {
        onSelect(selectEl.value);
      }
    };

    const clear = () => {
      searchInput.value = '';
      render(selectEl.value);
    };

    searchInput.addEventListener('input', () => {
      render();
    });

    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (searchInput.value) {
          e.preventDefault();
          clear();
        }
        return;
      }

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const len = selectEl.options.length;
        if (len === 0) return;
        e.preventDefault();
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        const nextIndex = Math.max(0, Math.min(len - 1, selectEl.selectedIndex + delta));
        if (nextIndex !== selectEl.selectedIndex) {
          selectEl.selectedIndex = nextIndex;
          if (typeof onSelect === 'function') {
            onSelect(selectEl.value);
          }
        }
      }
    });

    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        clear();
        searchInput.focus();
      });
    }

    updateClearVisibility();

    return {
      refresh: render,
      clear
    };
  }
};

if (typeof globalThis !== 'undefined') globalThis.NotebookPicker = NotebookPicker;
if (typeof module !== 'undefined' && module.exports) module.exports = NotebookPicker;
