FROM node:latest

WORKDIR /usr/local/app
COPY images ./images
COPY public ./public
COPY uploads ./uploads
COPY app.test.js ./
COPY eslint.config.mjs ./
COPY filesData.json ./
COPY index.js ./
COPY package.json ./
COPY package-lock.json ./

RUN npm install
EXPOSE 3000
CMD ["node", "index.js"]