document.getElementById('noteForm').addEventListener('submit', async function(e) {
    e.preventDefault();

    const note = document.getElementById('note').value;
    const fileInput = document.getElementById('fileInput');
    const file = fileInput.files[0];

    if (!note) {
        alert('Please enter a name for the file.');
        return;
    }

    if (!file) {
        alert('Please select a file to upload.');
        return;
    }

    const formData = new FormData();
    formData.append('note', note);
    formData.append('file', file);

    const response = await fetch('/upload', {
        method: 'POST',
        body: formData
    });

    if (response.ok) {
        alert('File uploaded successfully!');
        document.getElementById('note').value = '';
        document.getElementById('fileInput').value = '';
        loadFiles();
    } else {
        alert('Failed to upload file.');
    }
});

const formatSize = (bytes) => {
    if (typeof bytes !== 'number') return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
};

const formatDate = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

// Builds a table cell with plain text (never HTML), so a file name typed by a
// user cannot inject markup into the page.
const cell = (text, { title, className } = {}) => {
    const td = document.createElement('td');
    td.textContent = text ?? '—';
    if (title) td.title = title;
    if (className) td.className = className;
    return td;
};

async function loadFiles() {
    const response = await fetch('/files');
    const files = await response.json();

    const notesList = document.getElementById('notesList');
    notesList.innerHTML = '';

    const table = document.createElement('table');
    table.innerHTML = `
        <thead>
            <tr>
                <th>Name</th>
                <th>Size</th>
                <th>Type</th>
                <th>Access tier</th>
                <th>Created</th>
                <th>Last modified</th>
                <th>Action</th>
            </tr>
        </thead>
        <tbody>
        </tbody>
    `;
    const tbody = table.querySelector('tbody');

    files.forEach(file => {
        const row = document.createElement('tr');

        // Name, with the blob key underneath.
        const nameCell = cell(file.name);
        const key = document.createElement('div');
        key.className = 'file-key';
        key.textContent = file.key;
        nameCell.appendChild(key);
        row.appendChild(nameCell);

        row.appendChild(cell(formatSize(file.size), {
            title: typeof file.size === 'number' ? `${file.size.toLocaleString()} bytes` : undefined,
            className: 'numeric',
        }));
        row.appendChild(cell(file.contentType, { title: file.blobType }));
        row.appendChild(cell(
            file.accessTier ? `${file.accessTier}${file.accessTierInferred ? ' (default)' : ''}` : undefined,
            { title: file.accessTierInferred ? 'Inherited from the storage account default tier' : undefined },
        ));
        row.appendChild(cell(formatDate(file.createdOn)));
        row.appendChild(cell(formatDate(file.lastModified)));

        const actionCell = document.createElement('td');
        const deleteButton = document.createElement('button');
        deleteButton.textContent = 'Delete';
        deleteButton.addEventListener('click', () => deleteFile(file.key));
        actionCell.appendChild(deleteButton);
        row.appendChild(actionCell);

        tbody.appendChild(row);
    });

    notesList.appendChild(table);
}

async function deleteFile(fileKey) {
    const response = await fetch(`/files/${encodeURIComponent(fileKey)}`, {
        method: 'DELETE',
    });

    if (response.ok) {
        alert('File deleted successfully!');
        loadFiles();
    } else {
        alert('Failed to delete file.');
    }
}

document.addEventListener('DOMContentLoaded', loadFiles);

// Theme Toggle Functionality
const themeToggle = document.getElementById('themeToggle');
const currentTheme = localStorage.getItem('theme') || 'light';

document.documentElement.setAttribute('data-theme', currentTheme);
if (currentTheme === 'dark') {
    themeToggle.checked = true;
}

themeToggle.addEventListener('change', function() {
    const theme = themeToggle.checked ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('theme', theme);
});
