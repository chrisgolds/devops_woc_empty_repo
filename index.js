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

if (!isProduction) {
    console.log(`Using Azurite storage emulator at ${storage.url}`);
    // A fresh emulator starts empty, so create the container there on startup.
    containerClient.createIfNotExists()
        .catch(err => console.error('Error creating container:', err));
}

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

let files = loadFilesData();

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

            await blockBlobClient.uploadFile(req.file.path);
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

app.get('/files', (req, res) => {
    res.json(files);
});

app.delete('/files/:key', async (req, res) => {
    const fileKey = req.params.key;

    try {
        const blockBlobClient = containerClient.getBlockBlobClient(fileKey);
        await blockBlobClient.delete();
        console.log(JSON.stringify({ event: 'file_delete', blobName: fileKey }));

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
