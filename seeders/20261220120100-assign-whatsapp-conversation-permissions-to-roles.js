/* eslint-disable no-undef */
'use strict';

/**
 * El panel de conversaciones de Gema es solo para el administrador: muestra los
 * chats de todos los clientes y de todas las tiendas.
 */
/** @type {import('sequelize-cli').Migration} */
module.exports = {
	async up(queryInterface) {
		const [roles] = await queryInterface.sequelize.query(`
      SELECT id, name FROM public.role WHERE name IN ('admin')
    `);

		const [permissions] = await queryInterface.sequelize.query(`
      SELECT id, name FROM public.permission WHERE name IN (
        'whatsapp-conversation-read'
      )
    `);

		const roleMap = Object.fromEntries(roles.map(r => [r.name, r.id]));

		const rolePermissionPairs = permissions.map(p => ({
			roleId: roleMap['admin'],
			permissionId: p.id,
		}));

		await queryInterface.bulkInsert('role_permission', rolePermissionPairs, {});
	},

	async down(queryInterface, Sequelize) {
		await queryInterface.bulkDelete(
			'role_permission',
			{
				permissionId: Sequelize.literal(`(
        SELECT id FROM public.permission WHERE name IN (
          'whatsapp-conversation-read'
        )
      )`),
				roleId: Sequelize.literal(`(
        SELECT id FROM public.role WHERE name IN ('admin')
      )`),
			},
			{},
		);
	},
};
