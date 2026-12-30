import { Handler, Request } from 'express';
import { WhatsAppConversationService } from './service';
import { DateRange, StateFilter } from './types';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 366;
const DEFAULT_RANGE_DAYS = 7;
const STATE_FILTERS: StateFilter[] = [
	'all',
	'ai',
	'handed_off',
	'human',
	'unanswered',
];
const MAX_SEARCH_LENGTH = 100;

/** Fecha de hoy en Bogotá, como YYYY-MM-DD. */
const todayInBogota = (): string =>
	new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(
		new Date(),
	);

const shiftDays = (date: string, days: number): string =>
	new Date(new Date(`${date}T00:00:00Z`).getTime() + days * DAY_MS)
		.toISOString()
		.slice(0, 10);

/** Rechaza también fechas imposibles como 2026-02-30, que Date desbordaría. */
const isValidDate = (value: string): boolean => {
	if (!DATE_RE.test(value)) return false;
	const date = new Date(`${value}T00:00:00Z`);
	return !isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

/**
 * Rango pedido, o los últimos 7 días si no viene. Devuelve un mensaje de error
 * en vez del rango cuando los parámetros no sirven.
 */
const parseRange = (req: Request): DateRange | string => {
	const to = (req.query.to as string) || todayInBogota();
	const from =
		(req.query.from as string) || shiftDays(to, -(DEFAULT_RANGE_DAYS - 1));

	if (!isValidDate(from) || !isValidDate(to)) {
		return 'Las fechas deben tener el formato AAAA-MM-DD';
	}
	if (from > to) {
		return 'La fecha inicial no puede ser posterior a la final';
	}
	const days =
		(new Date(`${to}T00:00:00Z`).getTime() -
			new Date(`${from}T00:00:00Z`).getTime()) /
			DAY_MS +
		1;
	if (days > MAX_RANGE_DAYS) {
		return `El rango no puede superar ${MAX_RANGE_DAYS} días`;
	}
	return { from, to };
};

const toPositiveInt = (
	value: unknown,
	fallback: number,
	max: number,
): number => {
	const n = Number(value);
	return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
};

export class WhatsAppConversationController {
	private conversationService;

	constructor(conversationService: WhatsAppConversationService) {
		this.conversationService = conversationService;
	}

	getConversations: Handler = async (req, res, next) => {
		try {
			const range = parseRange(req);
			if (typeof range === 'string') {
				res.status(400).json({ message: range });
				return;
			}

			const state = STATE_FILTERS.includes(req.query.state as StateFilter)
				? (req.query.state as StateFilter)
				: 'all';
			const search =
				typeof req.query.search === 'string'
					? req.query.search.slice(0, MAX_SEARCH_LENGTH)
					: '';

			const result = await this.conversationService.list({
				...range,
				state,
				search,
				page: toPositiveInt(req.query.page, 1, Number.MAX_SAFE_INTEGER),
				pageSize: toPositiveInt(req.query.pageSize, 20, 100),
			});

			res.status(200).json(result);
		} catch (error) {
			next(error);
		}
	};

	getMessages: Handler = async (req, res, next) => {
		try {
			let before: Date | null = null;
			if (req.query.before) {
				before = new Date(req.query.before as string);
				if (isNaN(before.getTime())) {
					res.status(400).json({ message: 'La fecha de corte no es válida' });
					return;
				}
			}

			const { botPhoneNumberId, phoneNumber } = req.params;
			const result = await this.conversationService.messages(
				botPhoneNumberId,
				phoneNumber,
				before,
			);

			res.status(200).json(result);
		} catch (error) {
			next(error);
		}
	};

	getStats: Handler = async (req, res, next) => {
		try {
			const range = parseRange(req);
			if (typeof range === 'string') {
				res.status(400).json({ message: range });
				return;
			}

			const stats = await this.conversationService.stats(range);
			res.status(200).json({ stats, range });
		} catch (error) {
			next(error);
		}
	};

	getUnansweredQuestions: Handler = async (req, res, next) => {
		try {
			const range = parseRange(req);
			if (typeof range === 'string') {
				res.status(400).json({ message: range });
				return;
			}

			const questions =
				await this.conversationService.unansweredQuestions(range);
			res.status(200).json({ questions });
		} catch (error) {
			next(error);
		}
	};

	getFailedDeliveries: Handler = async (req, res, next) => {
		try {
			const range = parseRange(req);
			if (typeof range === 'string') {
				res.status(400).json({ message: range });
				return;
			}

			const deliveries = await this.conversationService.failedDeliveries(range);
			res.status(200).json({ deliveries });
		} catch (error) {
			next(error);
		}
	};
}
