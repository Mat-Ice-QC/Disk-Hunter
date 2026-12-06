document.addEventListener('DOMContentLoaded', () => {
    const logContainer = document.getElementById('log-container');
    const params = new URLSearchParams(window.location.search);
    const containerName = params.get('container');

    if (!containerName) {
        logContainer.innerHTML = '<p style="color: red;">Error: No container name specified in the URL.</p>';
        return;
    }

    logContainer.innerHTML = `<p>Fetching logs for <strong>${escapeHtml(containerName)}</strong>...</p>`;

    fetchLogs(containerName);
});

function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
}

async function fetchLogs(containerName) {
    const logContainer = document.getElementById('log-container');
    try {
        const response = await fetch(`/api/smart/logs/${containerName}`);
        const result = await response.json();

        if (result.status === 'success') {
            // Escape first: the log payload is raw container stdout and must
            // never be interpolated as HTML. Line breaks become <br> after.
            const logs = escapeHtml(result.logs).replace(/\n/g, '<br>');
            logContainer.innerHTML = `<pre class="log-box">${logs}</pre>`;
        } else {
            logContainer.innerHTML = `<p style="color: red;">Error fetching logs: ${escapeHtml(result.message)}</p>`;
        }
    } catch (error) {
        console.error('Failed to fetch logs:', error);
        logContainer.innerHTML = `<p style="color: red;">A network error occurred while fetching the logs.</p>`;
    }
}
