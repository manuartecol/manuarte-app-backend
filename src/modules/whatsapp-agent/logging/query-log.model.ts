import { DataTypes, Model } from 'sequelize';
import { sequelize } from '../../../config/database';

/**
 * `product_search`: búsqueda de producto en el catálogo.
 * `general_question`: pregunta general que Gema respondió sin una FAQ ni una
 * ficha que la respaldara.
 */
export type QueryType = 'product_search' | 'general_question';

export class WhatsAppQueryLogModel extends Model {
	public id!: string;
	public phoneNumber!: string;
	public botPhoneNumberId!: string;
	public rawText!: string;
	public searchTerms!: string[];
	public productFound!: boolean;
	public suggestionsShown!: boolean;
	public replyText!: string;
	public countryPrefix!: string | null;
	public queryType!: QueryType;
}

WhatsAppQueryLogModel.init(
	{
		id: {
			type: DataTypes.UUID,
			allowNull: false,
			defaultValue: DataTypes.UUIDV4,
			primaryKey: true,
		},
		phoneNumber: {
			type: DataTypes.STRING,
			allowNull: false,
		},
		botPhoneNumberId: {
			type: DataTypes.STRING,
			allowNull: false,
		},
		rawText: {
			type: DataTypes.TEXT,
			allowNull: false,
		},
		searchTerms: {
			type: DataTypes.ARRAY(DataTypes.TEXT),
			allowNull: false,
			defaultValue: [],
		},
		productFound: {
			type: DataTypes.BOOLEAN,
			allowNull: false,
			defaultValue: false,
		},
		suggestionsShown: {
			type: DataTypes.BOOLEAN,
			allowNull: false,
			defaultValue: false,
		},
		replyText: {
			type: DataTypes.TEXT,
			allowNull: false,
		},
		countryPrefix: {
			type: DataTypes.STRING(10),
			allowNull: true,
		},
		queryType: {
			type: DataTypes.STRING(32),
			allowNull: false,
			defaultValue: 'product_search',
		},
		createdDate: {
			type: DataTypes.DATE,
			allowNull: false,
			defaultValue: sequelize.fn('now'),
		},
		updatedDate: {
			type: DataTypes.DATE,
			allowNull: false,
			defaultValue: sequelize.fn('now'),
		},
	},
	{
		sequelize,
		tableName: 'whatsapp_query_log',
		schema: 'public',
		timestamps: true,
		createdAt: 'createdDate',
		updatedAt: 'updatedDate',
	},
);
