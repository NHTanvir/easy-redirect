// Shown for a moment when a YouTube video is opened while YouTube is blocked
// and some channels are allowed. The original URL is in the hash. The worker
// (youtube.js) decides where to go; if it can't, the video stays blocked.
(function () {
    'use strict';

    const title = document.getElementById('title');
    const text = document.getElementById('text');
    const retry = document.getElementById('retry');

    async function check() {
        retry.hidden = true;
        title.textContent = 'Checking channel…';
        text.textContent = 'Looking up who made this video.';
        let resp = null;
        try {
            resp = await chrome.runtime.sendMessage({ action: 'checkYouTubeVideo', url: location.hash.slice(1) });
        } catch (_) { /* handled below */ }
        if (resp && resp.ok) {
            location.replace(resp.url);
            return;
        }
        title.textContent = 'Video blocked';
        text.textContent = 'Easy Redirect couldn’t find out which channel made this video, so it stays blocked.';
        retry.hidden = false;
    }

    retry.addEventListener('click', check);
    check();
})();
