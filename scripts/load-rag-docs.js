/*
 * Sincroniza la tabla rag_docs con los archivos de rag/, que son la fuente
 * versionada de las FAQ y las fichas técnicas que usa Gema.
 *
 * Por qué existe: el script original se perdió con los archivos fuente. Los
 * archivos de rag/ se exportaron de la base el 2026-12-22, y local, staging y
 * producción tenían exactamente el mismo contenido (mismo md5).
 *
 * Formato: cada archivo tiene uno o más documentos, cada uno precedido por
 *   <!-- rag-doc: <título exacto> -->
 * La carpeta da el tipo: rag/faq → 'faq', rag/datasheet → 'datasheet'. El
 * título es la clave: cambiarlo equivale a crear un documento nuevo (el viejo
 * queda en la base y se informa, no se borra).
 *
 * Embeddings (comprobado contra los guardados):
 * - Ficha: embedding del contenido. Si el contenido cambia, se regenera y
 *   queda igual que si se hubiera cargado así desde el principio.
 * - FAQ: el original es un promedio de la pregunta y paráfrasis suyas, que no
 *   se pueden reproducir. No depende de la respuesta, así que editar la
 *   respuesta NO toca el embedding. Una FAQ nueva usa el de la pregunta.
 *
 * Con --prune también borra de la base lo que ya no está en rag/ (un título
 * corregido, una ficha dividida en otras partes): sin eso, la versión vieja
 * sigue en la base y Gema la puede encontrar. Se niega a borrar más de
 * MAX_PRUNE de una vez, por si falta una carpeta entera.
 *
 * Sin --apply solo muestra qué cambiaría. Contra staging o producción se corre
 * con `npm run migrate:env -- <entorno> rag:load`, que muestra ese resumen y
 * pide confirmación antes de escribir.
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { Client } = require('pg');
const OpenAI = require('openai').default ?? require('openai');

// Igual que db-target.js: las variables que inyecta migrate.ps1 ganan sobre .env
dotenv.config();
dotenv.config({ path: `.env.${process.env.NODE_ENV || 'development'}` });

const ROOT = path.join(__dirname, '..', 'rag');
const TYPES = { faq: 'faq', datasheet: 'datasheet' };
const MARKER = /^<!-- rag-doc: (.+) -->$/;
const EMBEDDING_MODEL = 'text-embedding-3-small'; // el mismo de OpenAIService
const MAX_PRUNE = 10;
const apply = process.argv.includes('--apply');
const prune = process.argv.includes('--prune');

/** Ignora espacios al final de línea y del texto: un editor no fuerza un cambio. */
const normalize = text =>
	text
		.split('\n')
		.map(line => line.trimEnd())
		.join('\n')
		.trim();

const readDocs = () => {
	const docs = [];
	for (const [folder, type] of Object.entries(TYPES)) {
		const dir = path.join(ROOT, folder);
		for (const file of fs
			.readdirSync(dir)
			.filter(f => f.endsWith('.txt'))
			.sort()) {
			const lines = fs
				.readFileSync(path.join(dir, file), 'utf8')
				.replace(/\r\n/g, '\n')
				.split('\n');
			let current = null;
			for (const line of lines) {
				const match = line.match(MARKER);
				if (match) {
					current = {
						type,
						title: match[1],
						lines: [],
						file: `${folder}/${file}`,
					};
					docs.push(current);
				} else if (current) {
					current.lines.push(line);
				} else if (line.trim()) {
					throw new Error(
						`${folder}/${file}: text before the first "<!-- rag-doc: ... -->" marker`,
					);
				}
			}
		}
	}

	const seen = new Set();
	return docs.map(doc => {
		const key = `${doc.type}\n${doc.title}`;
		if (seen.has(key))
			throw new Error(`${doc.file}: duplicated title "${doc.title}"`);
		seen.add(key);
		const content = doc.lines.join('\n').replace(/\n+$/, '');
		if (!content.trim())
			throw new Error(`${doc.file}: "${doc.title}" has no content`);
		return { type: doc.type, title: doc.title, content };
	});
};

/** Lo que se embebe para un documento nuevo o una ficha que cambió. */
const embeddingInput = doc =>
	doc.type === 'faq' ? doc.title.replace(/^FAQ - /, '') : doc.content;

(async () => {
	const docs = readDocs();

	const client = new Client({
		host: process.env.DB_HOST,
		port: Number(process.env.DB_PORT),
		database: process.env.DB_NAME,
		user: process.env.DB_USER,
		password: process.env.DB_PASSWORD,
	});
	await client.connect();

	try {
		const { rows } = await client.query(
			'SELECT type, title, content FROM rag_docs',
		);
		const inDb = new Map(rows.map(r => [`${r.type}\n${r.title}`, r]));
		const inFiles = new Set(docs.map(d => `${d.type}\n${d.title}`));

		const added = docs.filter(d => !inDb.has(`${d.type}\n${d.title}`));
		const changed = docs.filter(d => {
			const row = inDb.get(`${d.type}\n${d.title}`);
			return row && normalize(row.content) !== normalize(d.content);
		});
		const dbOnly = rows.filter(r => !inFiles.has(`${r.type}\n${r.title}`));

		console.log(`  files     : ${docs.length} documents in rag/`);
		console.log(`  database  : ${rows.length} documents`);
		console.log(`  unchanged : ${docs.length - added.length - changed.length}`);
		console.log(`  new       : ${added.length}`);
		added.forEach(d => console.log(`    + [${d.type}] ${d.title}`));
		console.log(`  changed   : ${changed.length}`);
		changed.forEach(d =>
			console.log(
				`    ~ [${d.type}] ${d.title}${d.type === 'faq' ? ' (text only, embedding kept)' : ''}`,
			),
		);
		if (dbOnly.length > 0) {
			console.log(
				prune
					? `  ${apply ? 'deleted' : 'to delete'} (not in rag/): ${dbOnly.length}`
					: `  only in database (kept; --prune deletes them): ${dbOnly.length}`,
			);
			dbOnly.forEach(r =>
				console.log(`    ${prune ? '-' : '?'} [${r.type}] ${r.title}`),
			);
		}
		if (prune && dbOnly.length > MAX_PRUNE) {
			throw new Error(
				`--prune would delete ${dbOnly.length} documents (limit ${MAX_PRUNE}). Check that rag/ is complete.`,
			);
		}

		const toDelete = prune ? dbOnly : [];
		if (added.length === 0 && changed.length === 0 && toDelete.length === 0) {
			console.log('\n  Nothing to load.');
			return;
		}
		if (!apply) {
			console.log('\n  Dry run: nothing was written. Pass --apply to load.');
			return;
		}

		// Los embeddings se piden antes de abrir la transacción.
		const toEmbed = [...added, ...changed.filter(d => d.type !== 'faq')];
		const embeddings = new Map();
		if (toEmbed.length > 0) {
			if (!process.env.OPENAI_API_KEY)
				throw new Error('OPENAI_API_KEY is not set');
			const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
			for (const doc of toEmbed) {
				const res = await openai.embeddings.create({
					model: EMBEDDING_MODEL,
					input: embeddingInput(doc),
				});
				embeddings.set(doc, `[${res.data[0].embedding.join(',')}]`);
			}
		}

		await client.query('BEGIN');
		for (const doc of added) {
			await client.query(
				'INSERT INTO rag_docs (type, title, content, embedding, "createdDate", "updatedDate") VALUES ($1, $2, $3, $4::vector, now(), now())',
				[doc.type, doc.title, doc.content, embeddings.get(doc)],
			);
		}
		for (const doc of changed) {
			if (doc.type === 'faq') {
				await client.query(
					'UPDATE rag_docs SET content = $3, "updatedDate" = now() WHERE type = $1 AND title = $2',
					[doc.type, doc.title, doc.content],
				);
			} else {
				await client.query(
					'UPDATE rag_docs SET content = $3, embedding = $4::vector, "updatedDate" = now() WHERE type = $1 AND title = $2',
					[doc.type, doc.title, doc.content, embeddings.get(doc)],
				);
			}
		}
		for (const row of toDelete) {
			await client.query(
				'DELETE FROM rag_docs WHERE type = $1 AND title = $2',
				[row.type, row.title],
			);
		}
		await client.query('COMMIT');
		console.log(
			`\n  Loaded: ${added.length} new, ${changed.length} changed, ${toDelete.length} deleted.`,
		);
	} catch (err) {
		await client.query('ROLLBACK').catch(() => {});
		throw err;
	} finally {
		await client.end().catch(() => {});
	}
})().catch(err => {
	console.error(`  rag:load failed: ${err.message}`);
	process.exitCode = 1;
});
