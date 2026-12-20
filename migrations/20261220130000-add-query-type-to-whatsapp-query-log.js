/* eslint-disable no-undef */
'use strict';

/**
 * Hasta ahora la tabla solo registraba búsquedas de producto. Desde aquí también
 * registra las preguntas generales que Gema respondió sin una FAQ ni una ficha
 * que la respaldara, para que el panel y el informe las muestren como preguntas
 * sin respuesta. Las filas existentes son todas búsquedas de producto.
 */
/** @type {import('sequelize-cli').Migration} */
module.exports = {
	async up(queryInterface, Sequelize) {
		await queryInterface.addColumn('whatsapp_query_log', 'queryType', {
			type: Sequelize.STRING(32),
			allowNull: false,
			defaultValue: 'product_search',
		});
	},

	async down(queryInterface) {
		await queryInterface.removeColumn('whatsapp_query_log', 'queryType');
	},
};
