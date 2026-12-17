/**
 * Unit tests for the FileVault Express apps (src/azure-sa and src/aws-s3).
 *
 * Run with:  npm test   (or: node --test)
 *
 * Uses only Node's built-in test runner (node:test), so no extra test
 * dependencies are needed. Each app's own dependencies must be installed
 * (npm ci inside src/azure-sa and src/aws-s3).
 *
 * No server is started and no port is opened: the app's listen() call is
 * disabled and each request is handed straight to the Express app as an
 * in-memory request/response pair.
 *
 * The cloud SDKs are replaced with in-memory fakes, so no Azure/AWS
 * credentials or network access are needed. Each app runs inside a temporary
 * working directory so the real filesData.json files are never modified.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// ---------------------------------------------------------------------------
// In-memory request helper (no listening server)
// ---------------------------------------------------------------------------

/**
 * Sends one request straight into an Express app and resolves with the
 * captured response: { status, headers, text, json() }.
 * `form` is an optional FormData, sent as a multipart/form-data body.
 */
async function inject(app, method, url, form) {
    const headers = { host: 'localhost' };
    let body = Buffer.alloc(0);
    if (form) {
        // Let the platform encode the multipart body and boundary for us.
        const encoded = new Request('http://localhost', { method: 'POST', body: form });
        body = Buffer.from(await encoded.arrayBuffer());
        headers['content-type'] = encoded.headers.get('content-type');
    }
    headers['content-length'] = String(body.length);

    // A real IncomingMessage (a readable stream, so multer can parse it),
    // attached to a socket that is never connected.
    const req = new http.IncomingMessage(new net.Socket());
    req.method = method;
    req.url = url;
    req.headers = headers;
    req.push(body);
    req.push(null);

    // A real ServerResponse for headers/status, with write/end captured in memory.
    const res = new http.ServerResponse(req);
    const chunks = [];
    const collect = (chunk, encoding) => {
        if (chunk && typeof chunk !== 'function') {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
        }
    };

    return new Promise((resolve, reject) => {
        res.write = (chunk, encoding, cb) => {
            collect(chunk, encoding);
            [encoding, cb].find((f) => typeof f === 'function')?.();
            return true;
        };
        res.end = (chunk, encoding, cb) => {
            collect(chunk, encoding);
            [chunk, encoding, cb].find((f) => typeof f === 'function')?.();
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({
                status: res.statusCode,
                headers: res.getHeaders(),
                text,
                json: () => JSON.parse(text),
            });
            process.nextTick(() => res.emit('finish'));
            return res;
        };
        try {
            app(req, res);
        } catch (err) {
            reject(err);
        }
    });
}

// ---------------------------------------------------------------------------
// App loader
// ---------------------------------------------------------------------------

/**
 * Loads an app's index.js with the given modules mocked, inside a fresh temp
 * directory, and returns helpers for sending requests to it. The app's
 * listen() call is replaced with a no-op, so no port is ever opened.
 */
function loadApp(appDir, mocks, { seedFiles } = {}) {
    const originalCwd = process.cwd();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filevault-test-'));
    process.chdir(tmpDir);

    if (seedFiles) {
        fs.writeFileSync(path.join(tmpDir, 'filesData.json'), JSON.stringify(seedFiles));
    }

    let capturedApp;
    const originalLoad = Module._load;
    Module._load = function (request, parent, isMain) {
        if (Object.prototype.hasOwnProperty.call(mocks, request)) {
            return mocks[request];
        }
        const loaded = originalLoad.call(this, request, parent, isMain);
        if (request === 'express' && parent && parent.filename.startsWith(appDir)) {
            // Wrap express() so we can grab the app and disable listen().
            const wrapped = (...args) => {
                const app = loaded(...args);
                app.listen = () => ({ close() {} });
                capturedApp = app;
                return app;
            };
            return Object.assign(wrapped, loaded);
        }
        return loaded;
    };

    const entry = path.join(appDir, 'index.js');
    try {
        delete require.cache[require.resolve(entry)];
        require(entry);
    } finally {
        Module._load = originalLoad;
    }

    return {
        get: (url) => inject(capturedApp, 'GET', url),
        post: (url, form) => inject(capturedApp, 'POST', url, form),
        del: (url) => inject(capturedApp, 'DELETE', url),
        readFilesData: () => JSON.parse(fs.readFileSync(path.join(tmpDir, 'filesData.json'), 'utf8')),
        uploadsDirContents: () => {
            const dir = path.join(tmpDir, 'uploads');
            return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
        },
        close() {
            process.chdir(originalCwd);
            fs.rmSync(tmpDir, { recursive: true, force: true });
        },
    };
}

function uploadForm({ note, content = 'hello world', filename = 'hello.txt', withFile = true } = {}) {
    const form = new FormData();
    if (note !== undefined) form.append('note', note);
    if (withFile) form.append('file', new Blob([content], { type: 'text/plain' }), filename);
    return form;
}

// Silence the apps' console.error output for expected failure cases.
function muteConsoleError() {
    const original = console.error;
    console.error = () => {};
    return () => { console.error = original; };
}

// ---------------------------------------------------------------------------
// Shared tests
// ---------------------------------------------------------------------------

/**
 * The same behaviour checks run against both apps; only the cloud fake differs.
 * `fake` exposes: reset(), uploads (array of { key, content }), deletes (array
 * of keys), failUpload / failDelete flags.
 */
function sharedAppTests(name, appDir, createFake) {
    describe(name, () => {
        let app;
        let fake;
        const seed = [{ name: 'Existing file', key: 'existing-key' }];

        before(() => {
            fake = createFake();
            app = loadApp(appDir, fake.mocks, { seedFiles: seed });
        });

        after(() => app.close());

        beforeEach(() => fake.reset());

        describe('GET /files', () => {
            it('returns the files loaded from filesData.json at startup', async () => {
                const res = await app.get('/files');
                assert.equal(res.status, 200);
                assert.match(res.headers['content-type'], /application\/json/);
                assert.deepEqual(res.json(), seed);
            });
        });

        describe('static files', () => {
            it('serves the front-end from public/', async () => {
                const res = await app.get('/');
                assert.equal(res.status, 200);
                assert.match(res.headers['content-type'], /text\/html/);
                assert.match(res.text, /<html/i);
            });
        });

        describe('POST /upload', () => {
            it('rejects a request with no file name (note)', async () => {
                const res = await app.post('/upload', uploadForm());
                assert.equal(res.status, 400);
                assert.equal(res.text, 'File name is required.');
                assert.equal(fake.uploads.length, 0);
            });

            it('rejects a request with a name but no file', async () => {
                const res = await app.post('/upload', uploadForm({ note: 'No file', withFile: false }));
                assert.equal(res.status, 400);
                assert.equal(res.text, 'No file uploaded.');
                assert.equal(fake.uploads.length, 0);
            });

            it('uploads the file to cloud storage and records it', async () => {
                const res = await app.post('/upload', uploadForm({ note: 'My report', content: 'report contents' }));
                assert.equal(res.status, 200);
                assert.equal(res.text, 'File uploaded successfully.');

                // Sent to the cloud with the right contents
                assert.equal(fake.uploads.length, 1);
                const { key, content } = fake.uploads[0];
                assert.equal(content, 'report contents');

                // Recorded in memory (GET /files) and on disk (filesData.json)
                const listed = (await app.get('/files')).json();
                assert.deepEqual(listed.at(-1), { name: 'My report', key });
                assert.deepEqual(app.readFilesData().at(-1), { name: 'My report', key });

                // Local temp copy removed
                assert.equal(app.uploadsDirContents().includes(key), false);
            });

            it('returns 500 and does not record the file when the cloud upload fails', async () => {
                fake.failUpload = true;
                const before = (await app.get('/files')).json();
                const restore = muteConsoleError();
                try {
                    const res = await app.post('/upload', uploadForm({ note: 'Will fail' }));
                    assert.equal(res.status, 500);
                    assert.equal(res.text, 'Failed to upload file.');
                } finally {
                    restore();
                }
                assert.deepEqual((await app.get('/files')).json(), before);
            });
        });

        describe('DELETE /files/:key', () => {
            it('deletes the file from cloud storage and removes the record', async () => {
                const res = await app.del('/files/existing-key');
                assert.equal(res.status, 200);
                assert.equal(res.text, 'File deleted successfully.');

                assert.deepEqual(fake.deletes, ['existing-key']);

                const listed = (await app.get('/files')).json();
                assert.equal(listed.some((f) => f.key === 'existing-key'), false);
                assert.equal(app.readFilesData().some((f) => f.key === 'existing-key'), false);
            });

            it('returns 500 and keeps the record when the cloud delete fails', async () => {
                // Add a file to try to delete
                await app.post('/upload', uploadForm({ note: 'Keep me' }));
                const { key } = fake.uploads[0];

                fake.failDelete = true;
                const restore = muteConsoleError();
                try {
                    const res = await app.del(`/files/${key}`);
                    assert.equal(res.status, 500);
                    assert.equal(res.text, 'Failed to delete file.');
                } finally {
                    restore();
                }
                const listed = (await app.get('/files')).json();
                assert.equal(listed.some((f) => f.key === key), true);
            });
        });
    });
}

// ---------------------------------------------------------------------------
// Cloud SDK fakes
// ---------------------------------------------------------------------------

function baseFake() {
    return {
        uploads: [],
        deletes: [],
        failUpload: false,
        failDelete: false,
        reset() {
            this.uploads = [];
            this.deletes = [];
            this.failUpload = false;
            this.failDelete = false;
        },
    };
}

function createAzureFake() {
    const fake = baseFake();
    class StorageSharedKeyCredential {
        constructor(accountName, accountKey) {
            Object.assign(this, { accountName, accountKey });
        }
    }
    class BlobServiceClient {
        constructor(url, credential) {
            Object.assign(this, { url, credential });
        }
        getContainerClient(containerName) {
            return {
                containerName,
                getBlockBlobClient: (blobName) => ({
                    async uploadFile(filePath) {
                        if (fake.failUpload) throw new Error('simulated Azure upload failure');
                        fake.uploads.push({ key: blobName, content: fs.readFileSync(filePath, 'utf8') });
                    },
                    async delete() {
                        if (fake.failDelete) throw new Error('simulated Azure delete failure');
                        fake.deletes.push(blobName);
                    },
                }),
            };
        }
    }
    fake.mocks = { '@azure/storage-blob': { BlobServiceClient, StorageSharedKeyCredential } };
    return fake;
}

function createAwsFake() {
    const fake = baseFake();
    class PutObjectCommand {
        constructor(input) { this.input = input; }
    }
    class DeleteObjectCommand {
        constructor(input) { this.input = input; }
    }
    class S3Client {
        constructor(config) { this.config = config; }
        async send(command) {
            if (command instanceof DeleteObjectCommand) {
                if (fake.failDelete) throw new Error('simulated S3 delete failure');
                fake.deletes.push(command.input.Key);
            }
            return {};
        }
    }
    class Upload {
        constructor({ client, params }) { Object.assign(this, { client, params }); }
        async done() {
            // Consume the read stream (the real SDK would) before the app unlinks the file.
            const chunks = [];
            for await (const chunk of this.params.Body) chunks.push(chunk);
            if (fake.failUpload) throw new Error('simulated S3 upload failure');
            fake.uploads.push({ key: this.params.Key, content: Buffer.concat(chunks).toString('utf8') });
        }
    }
    fake.mocks = {
        '@aws-sdk/client-s3': { S3Client, PutObjectCommand, DeleteObjectCommand },
        '@aws-sdk/lib-storage': { Upload },
    };
    return fake;
}

// ---------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------

process.env.AZURE_STORAGE_ACCOUNT_NAME = 'testaccount';
process.env.AZURE_STORAGE_ACCOUNT_KEY = Buffer.from('test-key').toString('base64');
process.env.AZURE_CONTAINER_NAME = 'test-container';
process.env.AWS_REGION = 'eu-west-2';
process.env.AWS_ACCESS_KEY_ID = 'test-access-key';
process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
process.env.S3_BUCKET_NAME = 'test-bucket';

sharedAppTests('Azure Storage Account app (src/azure-sa)', path.join(__dirname, 'src', 'azure-sa'), createAzureFake);
sharedAppTests('AWS S3 app (src/aws-s3)', path.join(__dirname, 'src', 'aws-s3'), createAwsFake);
