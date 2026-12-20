/* eslint-disable no-undef */
'use strict';

/**
 * El panel de conversaciones agrupa y abre los mensajes por línea y cliente
 * dentro de un rango de fechas. El índice por fecha ya existe; este cubre la
 * vista de una conversación y la ventana de 24 h del envío de documentos.
 */
/** @type {import('sequelize-cli').Migration} */
module.exports = {
	async up(queryInterface) {
		await queryInterface.addIndex(
			'whatsapp_message_log',
			['botPhoneNumberId', 'phoneNumber', 'createdDate'],
			{ name: 'idx_whatsapp_message_log_line_phone_date' },
		);
	},

	async down(queryInterface) {
		await queryInterface.removeIndex(
			'whatsapp_message_log',
			'idx_whatsapp_message_log_line_phone_date',
		);
	},
};
