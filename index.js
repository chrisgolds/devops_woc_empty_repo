const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const { BlobServiceClient, StorageSharedKeyCredential } = require('@azure/storage-blob');

const app = express();
const PORT = process.env.PORT || 3000;

const upload = multer({ dest: 'uploads/' });

const isProduction = process.env.NODE_ENV === 'production';

const storage = {
        accountName: process.env.AZURE_STORAGE_ACCOUNT_NAME,
        accountKey: process.env.AZURE_STORAGE_ACCOUNT_KEY,
        url: isProduction ?
            `https://${process.env.AZURE_STORAGE_ACCOUNT_NAME}.blob.core.windows.net`
            : `http://${process.env.AZURITE_HOST || '127.0.0.1'}:10000/${process.env.AZURE_STORAGE_ACCOUNT_NAME}`,
        containerName: process.env.AZURE_CONTAINER_NAME,
    }

const sharedKeyCredential = new StorageSharedKeyCredential(storage.accountName, storage.accountKey);
const blobServiceClient = new BlobServiceClient(storage.url, sharedKeyCredential);
const containerClient = blobServiceClient.getContainerClient(storage.containerName);

// A fresh emulator starts empty, so create the container there on startup.
const containerReady = isProduction
    ? Promise.resolve()
    : (console.log(`Using Azurite storage emulator at ${storage.url}`),
        containerClient.createIfNotExists()
            .catch(err => console.error('Error creating container:', err)));

// Blob metadata key holding the display name entered on the front end.
// Metadata values must be header-safe ASCII, so the name is URI-encoded.
const FILE_NAME_METADATA_KEY = 'filename';

const filesDataPath = './filesData.json';

const loadFilesData = () => {
    if (fs.existsSync(filesDataPath)) {
        const data = fs.readFileSync(filesDataPath);
        return JSON.parse(data);
    }
    return [];
};

const saveFilesData = (files) => {
    fs.writeFileSync(filesDataPath, JSON.stringify(files, null, 2));
};

// Display name stored in a blob's metadata, falling back to the blob name.
const displayNameOf = (blob) => {
    const storedName = blob.metadata?.[FILE_NAME_METADATA_KEY];
    if (!storedName) return blob.name;
    try {
        return decodeURIComponent(storedName);
    } catch {
        return storedName;
    }
};

// The blob properties shown in the file table. These come from the live
// listing, not filesData.json, so they reflect changes made in Azure
// (for example a lifecycle policy moving a blob to the Cool tier).
const blobDetailsOf = ({ properties = {} }) => ({
    size: properties.contentLength,
    contentType: properties.contentType,
    createdOn: properties.createdOn,
    lastModified: properties.lastModified,
    accessTier: properties.accessTier,
    accessTierInferred: properties.accessTierInferred,
    blobType: properties.blobType,
});

const listBlobs = async () => {
    const blobs = [];
    for await (const blob of containerClient.listBlobsFlat({ includeMetadata: true })) {
        blobs.push(blob);
    }
    return blobs;
};

// Rebuilds the file list from the blobs in the container.
const loadFilesFromBlobs = async () =>
    (await listBlobs()).map(blob => ({ name: displayNameOf(blob), key: blob.name }));

// Adds each blob's properties to its file entry. If the listing fails the
// plain entries are returned, so the table still shows names and keys.
const withBlobDetails = async (fileList) => {
    let blobsByKey;
    try {
        blobsByKey = new Map((await listBlobs()).map(blob => [blob.name, blob]));
    } catch (err) {
        console.error('Error listing blobs for file details:', err);
        return fileList;
    }
    return fileList.map(file => {
        const blob = blobsByKey.get(file.key);
        return blob?.properties ? { ...file, ...blobDetailsOf(blob) } : file;
    });
};

let files = loadFilesData();

// When the container app scales to zero the local filesData.json is lost, so
// on a cold start with no saved data, repopulate the list from Blob Storage.
const filesReady = files.length > 0
    ? Promise.resolve()
    : containerReady
        .then(loadFilesFromBlobs)
        .then(blobFiles => {
            if (blobFiles.length > 0) {
                // Keep anything uploaded while the listing was in progress.
                const known = new Set(blobFiles.map(file => file.key));
                files = [...blobFiles, ...files.filter(file => !known.has(file.key))];
                saveFilesData(files);
            }
        })
        .catch(err => console.error('Error loading files from Blob Storage:', err));

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.post('/upload', upload.single('file'), async (req, res) => {
    const fileName = req.body.note;
    if (!fileName) {
        return res.status(400).send('File name is required.');
    }

    if (req.file) {
        // Keep the original extension on the blob name so storage logs show the
        // file type. Only short alphanumeric extensions are kept.
        const ext = path.extname(req.file.originalname || '').toLowerCase();
        const safeExt = /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
        const blobName = req.file.filename + safeExt;

        // Structured audit line, picked up by Log Analytics
        // (ContainerAppConsoleLogs_CL) and used by the Azure Monitor alerts.
        console.log(JSON.stringify({
            event: 'file_upload_attempt',
            originalName: req.file.originalname,
            extension: safeExt.replace('.', ''),
            blobName,
            sizeBytes: req.file.size,
        }));

        try {
            const blockBlobClient = containerClient.getBlockBlobClient(blobName);

            await blockBlobClient.uploadFile(req.file.path, {
                metadata: { [FILE_NAME_METADATA_KEY]: encodeURIComponent(fileName) },
                // Without this every blob is stored as application/octet-stream.
                blobHTTPHeaders: { blobContentType: req.file.mimetype || 'application/octet-stream' },
            });
            fs.unlinkSync(req.file.path); // remove the file locally after upload

            files.push({ name: fileName, key: blobName });
            saveFilesData(files);

            res.status(200).send('File uploaded successfully.');
        } catch (err) {
            console.error('Error uploading file:', err);
            res.status(500).send('Failed to upload file.');
        }
    } else {
        res.status(400).send('No file uploaded.');
    }
});

app.get('/files', async (req, res) => {
    await filesReady;
    res.json(await withBlobDetails(files));
});

app.delete('/files/:key', async (req, res) => {
    const fileKey = req.params.key;
    await filesReady;

    try {
        const blockBlobClient = containerClient.getBlockBlobClient(fileKey);
        await blockBlobClient.delete();

        files = files.filter(file => file.key !== fileKey);
        saveFilesData(files);

        res.status(200).send('File deleted successfully.');
    } catch (err) {
        console.error('Error deleting file:', err);
        res.status(500).send('Failed to delete file.');
    }
});

app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});
