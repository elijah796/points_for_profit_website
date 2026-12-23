/* On static hosting (for example, Netlify or GitHub Pages) the Nonprofit and
   Manager login pages do not exist, because the Node app server serves them.
   Check for those pages when the chooser loads. If they are missing, show a
   clear note and disable the two buttons so visitors do not land on a dead
   page. On the Node server the check succeeds and nothing changes. */
(function () {
  const main = document.querySelector('.pfp-chooser-main');
  if (!main) return;

  const links = Array.from(document.querySelectorAll('.pfp-chooser-card a'))
    .filter((link) => /^\/(nonprofit|manager)(\/|$)/.test(link.getAttribute('href') || ''));
  if (!links.length) return;

  function check(link) {
    return fetch(link.getAttribute('href'), { method: 'GET', redirect: 'manual', cache: 'no-store' })
      .then((response) => response.status)
      .catch(() => null);
  }

  Promise.all(links.map(check)).then((statuses) => {
    // Every login page answering 404 means the app server is not on this site.
    if (!statuses.length || statuses.some((status) => status !== 404)) return;
    showUnavailable();
  });

  function showUnavailable() {
    if (document.getElementById('pfp-login-unavailable')) return;

    const note = document.createElement('p');
    note.id = 'pfp-login-unavailable';
    note.className = 'pfp-alert pfp-alert-err pfp-chooser-alert';
    note.setAttribute('role', 'alert');
    note.textContent =
      'The Nonprofit and Manager login pages are not part of this copy of the website. ' +
      'They need the Points For Profit app server. Contact Points For Profit if you need to log in.';

    const header = main.querySelector('.pfp-chooser-header');
    if (header) {
      header.insertAdjacentElement('afterend', note);
    } else {
      main.insertBefore(note, main.firstChild);
    }

    links.forEach((link) => {
      link.classList.add('is-disabled');
      link.setAttribute('aria-disabled', 'true');
      link.setAttribute('tabindex', '-1');
      link.addEventListener('click', (event) => event.preventDefault());
    });
  }
})();
