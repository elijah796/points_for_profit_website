/* Points For Profit points system - client helpers for the nonprofit and manager sites. */
(function () {
  'use strict';

  function fmtPoints(n) {
    var num = Math.trunc(Number(n) || 0);
    var sign = num < 0 ? '-' : '';
    return sign + Math.abs(num).toLocaleString('en-US') + ' pts';
  }

  function fmtCents(cents) {
    var n = Math.trunc(Number(cents) || 0);
    var sign = n < 0 ? '-' : '';
    var abs = Math.abs(n);
    return sign + '$' + Math.floor(abs / 100).toLocaleString('en-US') + '.' + String(abs % 100).padStart(2, '0');
  }

  // Parse a dollar string to whole cents without floating point math.
  function parseDollarsToCents(value) {
    var s = String(value === undefined || value === null ? '' : value).trim().replace(/[$, \s]/g, '');
    if (!s) return null;
    var m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
    if (!m) return null;
    var whole = Number(m[1]);
    var frac = Number((m[2] || '').padEnd(2, '0'));
    var cents = whole * 100 + frac;
    if (!Number.isSafeInteger(cents) || cents <= 0) return null;
    return cents;
  }

  function site() {
    return window.PFP_SITE === 'manager' ? 'manager' : 'nonprofit';
  }

  function debounce(fn, wait) {
    var timer = null;
    return function () {
      var args = arguments;
      var ctx = this;
      clearTimeout(timer);
      timer = setTimeout(function () {
        fn.apply(ctx, args);
      }, wait);
    };
  }

  function showFormError(form, message) {
    var box = form.querySelector('.pfp-form-error');
    if (!box) {
      box = document.createElement('div');
      box.className = 'pfp-alert pfp-alert-err pfp-form-error';
      box.setAttribute('role', 'alert');
      form.insertBefore(box, form.firstChild);
    }
    box.textContent = message;
    box.hidden = false;
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function clearFormError(form) {
    var box = form.querySelector('.pfp-form-error');
    if (box) box.hidden = true;
  }

  // ---------- Searchable organization picker ----------
  function setupCombo(root) {
    if (!root || root.dataset.comboReady) return;
    root.dataset.comboReady = '1';

    var input = root.querySelector('[data-combo-input]');
    var hidden = root.querySelector('[data-combo-value]');
    var list = root.querySelector('[data-combo-list]');
    if (!input || !hidden || !list) return;

    var orgs = Array.isArray(window.PFP_ORGS) ? window.PFP_ORGS : [];
    var current = [];

    function choose(org) {
      hidden.value = String(org.id);
      input.value = org.name;
      list.hidden = true;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function render(query) {
      var q = String(query || '').toLowerCase().trim();
      current = orgs
        .filter(function (o) {
          if (!q) return true;
          if (q === 'nonprofit' || q === 'nonprofits') return o.kind === 'nonprofit';
          if (q === 'business' || q === 'businesses') return o.kind === 'business';
          return o.name.toLowerCase().indexOf(q) !== -1;
        })
        .slice(0, 80);

      list.innerHTML = '';
      if (!current.length) {
        var empty = document.createElement('div');
        empty.className = 'pfp-combo-empty';
        empty.textContent = 'No organizations match.';
        list.appendChild(empty);
      }
      current.forEach(function (org) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pfp-combo-option';
        var name = document.createElement('span');
        name.textContent = org.name;
        var kind = document.createElement('small');
        kind.textContent = org.kind === 'nonprofit' ? 'Nonprofit' : 'Business';
        btn.appendChild(name);
        btn.appendChild(kind);
        btn.addEventListener('mousedown', function (e) {
          e.preventDefault();
          choose(org);
        });
        list.appendChild(btn);
      });
      list.hidden = false;
    }

    input.addEventListener('focus', function () {
      var selectedName = '';
      var found = orgs.find(function (o) {
        return String(o.id) === String(hidden.value);
      });
      if (found) selectedName = found.name;
      render(input.value === selectedName ? '' : input.value);
    });

    input.addEventListener('input', function () {
      hidden.value = '';
      render(input.value);
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') list.hidden = true;
      if (e.key === 'Enter' && !list.hidden && current.length) {
        e.preventDefault();
        choose(current[0]);
      }
    });

    input.addEventListener('blur', function () {
      setTimeout(function () {
        list.hidden = true;
        if (!hidden.value && input.value.trim()) {
          var match = orgs.find(function (o) {
            return o.name.toLowerCase() === input.value.trim().toLowerCase();
          });
          if (match) {
            hidden.value = String(match.id);
            input.value = match.name;
            input.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
      }, 150);
    });

    if (hidden.value && !input.value) {
      var initial = orgs.find(function (o) {
        return String(o.id) === String(hidden.value);
      });
      if (initial) input.value = initial.name;
    }
  }

  // ---------- Points preview ----------
  function renderPreview(previewRoot, data) {
    if (!previewRoot) return;
    var baseEl = previewRoot.querySelector('[data-preview-base]');
    var bonusEl = previewRoot.querySelector('[data-preview-bonus]');
    var totalEl = previewRoot.querySelector('[data-preview-total]');
    var breakdownEl = previewRoot.querySelector('[data-preview-breakdown]');
    var formulaEl = previewRoot.querySelector('[data-preview-formula]');

    if (!data || !data.ok) {
      if (baseEl) baseEl.textContent = '—';
      if (bonusEl) bonusEl.textContent = '—';
      if (totalEl) totalEl.textContent = '—';
      if (breakdownEl) breakdownEl.innerHTML = '';
      if (formulaEl) {
        formulaEl.textContent = (data && data.error) || 'Choose an organization and enter an amount to see the points.';
      }
      return;
    }

    if (baseEl) baseEl.textContent = data.basePointsText;
    if (bonusEl) bonusEl.textContent = data.bonusPointsText;
    if (totalEl) totalEl.textContent = data.totalPointsText;

    if (breakdownEl) {
      breakdownEl.innerHTML = '';
      (data.bonusLines || []).forEach(function (line) {
        var row = document.createElement('div');
        row.className = 'pfp-preview-bonus-line';
        row.textContent = '+ ' + line.name + ': ' + line.detail + ' = ' + fmtPoints(line.points);
        breakdownEl.appendChild(row);
      });
    }

    if (formulaEl) {
      var text = data.baseFormula;
      if (data.bonusLines && data.bonusLines.length) {
        text += ' + bonus ' + data.bonusPointsText;
      }
      text += ' = ' + data.totalPointsText;
      formulaEl.textContent = text;
    }
  }

  function fetchQuote(params) {
    var qs = new URLSearchParams();
    qs.set('organization_id', params.organizationId);
    qs.set('amount', params.amount);
    if (params.date) qs.set('date', params.date);
    return fetch('/' + site() + '/api/quote?' + qs.toString(), {
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    })
      .then(function (res) {
        return res.json();
      })
      .catch(function () {
        return { ok: false, error: 'Could not calculate points. Check your connection and try again.' };
      });
  }

  // ---------- Purchase form (nonprofit create/edit and manager edit) ----------
  function setupPurchaseForm(form) {
    if (form.dataset.purchaseReady) return;
    form.dataset.purchaseReady = '1';

    var combo = form.querySelector('[data-combo]');
    if (combo) setupCombo(combo);
    var orgHidden = form.querySelector('[data-combo-value]');
    var amountInput = form.querySelector('[data-amount-input]');
    var dateInput = form.querySelector('[data-date-input]');
    var fileInput = form.querySelector('[data-file-input]');
    var cameraInput = form.querySelector('[data-camera-input]');
    var previewRoot = form.querySelector('[data-preview="purchase"]');
    var fileStatus = form.querySelector('[data-file-status]');
    var scanStatus = form.querySelector('[data-scan-status]');
    var localPreview = form.querySelector('[data-local-preview]');
    var cameraTrigger = form.querySelector('[data-camera-trigger]');
    var fileTrigger = form.querySelector('[data-file-trigger]');
    var previewUrl = null;

    function updateQuote() {
      if (!previewRoot) return;
      var orgId = orgHidden ? Number(orgHidden.value) : 0;
      var cents = amountInput ? parseDollarsToCents(amountInput.value) : null;
      if (!orgId || !cents) {
        renderPreview(previewRoot, null);
        return;
      }
      fetchQuote({
        organizationId: orgId,
        amount: amountInput.value,
        date: dateInput ? dateInput.value : '',
      }).then(function (data) {
        renderPreview(previewRoot, data);
      });
    }
    var debouncedQuote = debounce(updateQuote, 250);

    if (orgHidden) orgHidden.addEventListener('change', debouncedQuote);
    if (combo) {
      var comboInput = combo.querySelector('[data-combo-input]');
      if (comboInput) comboInput.addEventListener('input', debouncedQuote);
    }
    if (amountInput) amountInput.addEventListener('input', debouncedQuote);
    if (dateInput) dateInput.addEventListener('change', debouncedQuote);

    function setPreviewImage(file) {
      if (!localPreview) return;
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
        previewUrl = null;
      }
      if (localPreview.dataset.objectUrl) {
        URL.revokeObjectURL(localPreview.dataset.objectUrl);
        delete localPreview.dataset.objectUrl;
      }
      localPreview.innerHTML = '';
      if (file && /^image\//i.test(file.type || '')) {
        previewUrl = URL.createObjectURL(file);
        var img = document.createElement('img');
        img.src = previewUrl;
        img.alt = 'Selected receipt preview';
        localPreview.appendChild(img);
        localPreview.hidden = false;
      } else {
        localPreview.hidden = true;
      }
    }

    function runOcr(file) {
      if (!scanStatus) return;
      scanStatus.className = 'pfp-scan-status is-loading';
      scanStatus.textContent = 'Reading the receipt with OCR. This can take a few seconds…';
      var fd = new FormData();
      fd.append('receipt', file);
      fetch('/' + site() + '/api/ocr', { method: 'POST', body: fd, credentials: 'same-origin' })
        .then(function (res) {
          return res.json();
        })
        .then(function (data) {
          if (!data.ok) {
            scanStatus.className = 'pfp-scan-status is-error';
            scanStatus.textContent = (data.error || 'Could not read that receipt.') + ' You can still type the details by hand.';
            return;
          }
          var notes = [];
          if (data.matchedOrganizationId) {
            // Set the visible text first, then the hidden ID. Do not dispatch an
            // input event on the visible field: that would clear the hidden ID.
            if (combo) {
              var ci = combo.querySelector('[data-combo-input]');
              if (ci) ci.value = data.matchedOrganizationName || data.storeName || '';
            }
            if (orgHidden) {
              orgHidden.value = String(data.matchedOrganizationId);
              orgHidden.dispatchEvent(new Event('change', { bubbles: true }));
            }
            notes.push('store: ' + (data.matchedOrganizationName || 'matched'));
          } else if (data.readStoreName) {
            notes.push('store read as “' + data.readStoreName + '” (pick it from the list)');
          } else {
            notes.push('store name (choose it from the list)');
          }

          if (data.amountCents) {
            if (amountInput) {
              amountInput.value = (data.amountCents / 100).toFixed(2);
              amountInput.dispatchEvent(new Event('input', { bubbles: true }));
            }
            notes.push('amount ' + fmtCents(data.amountCents));
          } else {
            notes.push('amount (not found)');
          }

          if (data.date) {
            if (dateInput) {
              dateInput.value = data.date;
              dateInput.dispatchEvent(new Event('change', { bubbles: true }));
            }
            notes.push('date ' + data.date);
          } else {
            notes.push('date (not found)');
          }

          scanStatus.className = 'pfp-scan-status is-ok';
          scanStatus.textContent =
            'Receipt read. Filled: ' + notes.join(', ') + '. Check every field and fix anything that was read wrong before you save.';
          updateQuote();
        })
        .catch(function () {
          scanStatus.className = 'pfp-scan-status is-error';
          scanStatus.textContent = 'Could not read the receipt image. Type the details by hand.';
        });
    }

    function handleFile(file) {
      if (!file) return;
      if (fileStatus) {
        fileStatus.textContent = 'Attached: ' + file.name + ' (' + Math.max(1, Math.round(file.size / 1024)) + ' KB)';
      }
      setPreviewImage(file);
      clearFormError(form);
      var isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
      if (isPdf) {
        if (scanStatus) {
          scanStatus.className = 'pfp-scan-status';
          scanStatus.textContent = 'PDF attached. Automatic reading works on photos; type the store, date, and total by hand.';
        }
        return;
      }
      runOcr(file);
    }

    if (cameraTrigger && cameraInput) cameraTrigger.addEventListener('click', function () { cameraInput.click(); });
    if (fileTrigger && fileInput) fileTrigger.addEventListener('click', function () { fileInput.click(); });

    if (fileInput) {
      fileInput.addEventListener('change', function () {
        if (fileInput.files && fileInput.files[0]) handleFile(fileInput.files[0]);
      });
    }

    if (cameraInput) {
      cameraInput.addEventListener('change', function () {
        var file = cameraInput.files && cameraInput.files[0];
        if (!file) return;
        if (fileInput) {
          try {
            var dt = new DataTransfer();
            dt.items.add(file);
            fileInput.files = dt.files;
          } catch (e) {
            // If the browser cannot copy the file, keep it for OCR and tell the user.
            if (fileStatus) fileStatus.textContent = 'Camera photo could not be attached automatically. Use “Choose file” instead.';
            setPreviewImage(file);
            runOcr(file);
            return;
          }
        }
        handleFile(file);
      });
    }

    form.addEventListener('submit', function (e) {
      clearFormError(form);
      if (orgHidden && !orgHidden.value) {
        e.preventDefault();
        showFormError(form, 'Choose an organization from the search list.');
        return;
      }
      if (amountInput && !parseDollarsToCents(amountInput.value)) {
        e.preventDefault();
        showFormError(form, 'Enter an amount greater than $0.00 (for example 12.50).');
        return;
      }
    });

    updateQuote();
  }

  // ---------- Manager upload & split form ----------
  function setupSplitForm(form) {
    if (form.dataset.splitReady) return;
    form.dataset.splitReady = '1';

    var linesContainer = form.querySelector('[data-split-lines]');
    var template = form.querySelector('#split-line-template');
    var totalInput = form.querySelector('[data-split-total]');
    var dateInput = form.querySelector('[data-split-date]');
    var addBtn = form.querySelector('[data-add-line]');
    var warning = form.querySelector('[data-split-warning]');
    var submitBtn = form.querySelector('[data-split-submit]');
    var totalDisplay = form.querySelector('[data-split-total-display]');
    var sumDisplay = form.querySelector('[data-split-sum-display]');
    var remainingDisplay = form.querySelector('[data-split-remaining-display]');
    if (!linesContainer || !totalInput) return;

    function renumber() {
      var lines = linesContainer.querySelectorAll('[data-split-line]');
      lines.forEach(function (line, idx) {
        var title = line.querySelector('[data-split-line-title]');
        if (title) title.textContent = 'Line ' + (idx + 1);
        var remove = line.querySelector('[data-remove-line]');
        if (remove) remove.disabled = lines.length <= 1;
      });
    }

    function updateLinePreview(line) {
      var previewEl = line.querySelector('[data-split-preview]');
      var orgInput = line.querySelector('[data-combo-value]');
      var amountInput = line.querySelector('[data-split-amount]');
      if (!previewEl || !orgInput || !amountInput) return;
      var orgId = Number(orgInput.value);
      var cents = parseDollarsToCents(amountInput.value);
      if (!orgId || !cents) {
        previewEl.innerHTML = '<span class="pfp-muted pfp-small">Choose an organization and amount to see the points for this line.</span>';
        return;
      }
      previewEl.innerHTML = '<span class="pfp-muted pfp-small">Calculating points…</span>';
      fetchQuote({
        organizationId: orgId,
        amount: amountInput.value,
        date: dateInput ? dateInput.value : '',
      }).then(function (data) {
        if (!data.ok) {
          previewEl.innerHTML = '';
          var err = document.createElement('span');
          err.className = 'pfp-small pfp-error-text';
          err.textContent = data.error || 'Could not calculate points.';
          previewEl.appendChild(err);
          return;
        }
        previewEl.innerHTML = '';
        var main = document.createElement('div');
        main.className = 'split-preview-main';
        main.textContent =
          'Base ' + data.basePointsText + ' + Bonus ' + data.bonusPointsText + ' = ' + data.totalPointsText;
        previewEl.appendChild(main);
        var formula = document.createElement('div');
        formula.className = 'pfp-small pfp-muted';
        formula.textContent = data.baseFormula;
        previewEl.appendChild(formula);
        (data.bonusLines || []).forEach(function (bl) {
          var row = document.createElement('div');
          row.className = 'pfp-small';
          row.textContent = '+ ' + bl.name + ': ' + bl.detail + ' = ' + fmtPoints(bl.points);
          previewEl.appendChild(row);
        });
      });
    }

    var updatePreviewDebounced = function (line) {
      var fn = line._previewDebounced;
      if (!fn) {
        fn = debounce(function () { updateLinePreview(line); }, 250);
        line._previewDebounced = fn;
      }
      fn();
    };

    function wireLine(line) {
      setupCombo(line.querySelector('[data-combo]'));
      var orgInput = line.querySelector('[data-combo-value]');
      var amountInput = line.querySelector('[data-split-amount]');
      var removeBtn = line.querySelector('[data-remove-line]');
      if (orgInput) orgInput.addEventListener('change', function () { updatePreviewDebounced(line); updateSummary(); });
      if (amountInput) {
        amountInput.addEventListener('input', function () {
          updatePreviewDebounced(line);
          updateSummary();
        });
      }
      if (removeBtn) {
        removeBtn.addEventListener('click', function () {
          if (linesContainer.querySelectorAll('[data-split-line]').length <= 1) return;
          line.remove();
          renumber();
          updateSummary();
        });
      }
    }

    function updateSummary() {
      var lines = Array.prototype.slice.call(linesContainer.querySelectorAll('[data-split-line]'));
      var totalCents = parseDollarsToCents(totalInput.value);
      var sumCents = 0;
      var allHaveOrg = true;
      var allHaveAmount = true;

      lines.forEach(function (line) {
        var orgInput = line.querySelector('[data-combo-value]');
        var amountInput = line.querySelector('[data-split-amount]');
        if (!orgInput || !orgInput.value) allHaveOrg = false;
        var cents = amountInput ? parseDollarsToCents(amountInput.value) : null;
        if (!cents) allHaveAmount = false;
        else sumCents += cents;
      });

      if (totalDisplay) totalDisplay.textContent = totalCents ? fmtCents(totalCents) : '$0.00';
      if (sumDisplay) sumDisplay.textContent = fmtCents(sumCents);

      var remaining = totalCents ? totalCents - sumCents : 0;
      if (remainingDisplay) {
        remainingDisplay.textContent = totalCents
          ? (remaining >= 0 ? fmtCents(remaining) : '-' + fmtCents(-remaining) + ' over')
          : '—';
      }

      var anyLineStarted = lines.some(function (line) {
        var orgInput = line.querySelector('[data-combo-value]');
        var amountInput = line.querySelector('[data-split-amount]');
        return (orgInput && orgInput.value) || (amountInput && String(amountInput.value || '').trim() !== '');
      });

      var warningText = '';
      if (!lines.length) warningText = 'Add at least one split line.';
      else if (!totalCents && sumCents === 0 && !anyLineStarted) warningText = '';
      else if (totalCents && sumCents !== totalCents) {
        warningText =
          'Splits must add up to the receipt total (' + fmtCents(totalCents) + '). ' +
          (remaining > 0 ? 'Remaining: ' + fmtCents(remaining) + '.' : 'Over by ' + fmtCents(-remaining) + '.');
      } else if (allHaveOrg === false) {
        warningText = 'Each split line needs an organization spent at.';
      } else if (allHaveAmount === false) {
        warningText = 'Each split line needs an amount greater than $0.00.';
      } else if (!totalCents) {
        warningText = 'Enter the receipt total to check the split.';
      }

      var valid = !warningText && !!totalCents && lines.length > 0;
      if (warning) {
        warning.textContent = warningText;
        warning.hidden = !warningText;
        warning.className = 'pfp-alert ' + (warningText ? 'pfp-alert-err' : 'pfp-alert-ok');
      }
      if (submitBtn) submitBtn.disabled = !valid;
      form.dataset.splitValid = valid ? '1' : '0';
    }

    linesContainer.querySelectorAll('[data-split-line]').forEach(wireLine);

    if (addBtn && template) {
      addBtn.addEventListener('click', function () {
        var lines = linesContainer.querySelectorAll('[data-split-line]');
        if (lines.length >= 20) return;
        var fragment = template.content.cloneNode(true);
        var newLine = fragment.querySelector('[data-split-line]');
        linesContainer.appendChild(fragment);
        wireLine(newLine);
        renumber();
        updateSummary();
        var input = newLine.querySelector('[data-combo-input]');
        if (input) input.focus();
      });
    }

    totalInput.addEventListener('input', updateSummary);
    if (dateInput) {
      dateInput.addEventListener('change', function () {
        linesContainer.querySelectorAll('[data-split-line]').forEach(updateLinePreview);
      });
    }

    form.addEventListener('submit', function (e) {
      updateSummary();
      if (form.dataset.splitValid !== '1') {
        e.preventDefault();
        if (warning) {
          warning.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    });

    renumber();
    updateSummary();
  }

  // ---------- Rule form: show the organization picker only when needed ----------
  function setupRuleForm(form) {
    var applies = form.querySelector('[data-applies-to]');
    var orgField = form.querySelector('[data-specific-org-field]');
    var bonusType = form.querySelector('[data-bonus-type]');
    var hint = form.querySelector('[data-bonus-value-hint]');
    if (!applies) return;

    function syncOrgField() {
      if (!orgField) return;
      var show = applies.value === 'specific_organization';
      orgField.hidden = !show;
      var select = orgField.querySelector('select');
      if (select) select.disabled = !show;
    }
    function syncBonusHint() {
      if (!hint || !bonusType) return;
      hint.textContent =
        bonusType.value === 'per_dollar'
          ? 'Extra points for each $1 spent. Example: 500000 = 500,000 extra pts per $1 ($10.00 earns 5,000,000 bonus pts).'
          : 'A flat number of points added once when the rule matches.';
    }
    applies.addEventListener('change', syncOrgField);
    if (bonusType) bonusType.addEventListener('change', syncBonusHint);
    syncOrgField();
    syncBonusHint();
  }

  // ---------- Account form: organization picker only for nonprofit accounts ----------
  function setupAccountForm(form) {
    var role = form.querySelector('[data-account-role]');
    var orgField = form.querySelector('[data-account-org-field]');
    var orgSelect = form.querySelector('[data-account-org]');
    if (!role || !orgField || !orgSelect) return;

    function sync() {
      var isNonprofit = role.value === 'nonprofit';
      orgField.hidden = !isNonprofit;
      orgSelect.disabled = !isNonprofit;
      orgSelect.required = isNonprofit;
    }
    role.addEventListener('change', sync);
    sync();
  }

  function init() {
    document.querySelectorAll('form[data-confirm]').forEach(function (form) {
      form.addEventListener('submit', function (e) {
        if (!window.confirm(form.dataset.confirm || 'Are you sure?')) e.preventDefault();
      });
    });
    document.querySelectorAll('[data-combo]').forEach(setupCombo);
    document.querySelectorAll('[data-purchase-form]').forEach(setupPurchaseForm);
    document.querySelectorAll('[data-split-form]').forEach(setupSplitForm);
    document.querySelectorAll('[data-rule-form]').forEach(setupRuleForm);
    document.querySelectorAll('[data-account-form]').forEach(setupAccountForm);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
