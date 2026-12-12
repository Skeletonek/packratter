import { FastifyPluginAsync } from 'fastify';
import { distroPresets, knownArches } from '../../lib/distros.js';

const distrosRoutes: FastifyPluginAsync = async (fastify) => {
  // Read-only preset catalog for the create-repo and target forms. Available
  // to every signed-in user: maintainers manage targets, not just admins.
  fastify.get('/', async () => ({
    success: true,
    data: {
      deb: distroPresets('deb'),
      rpm: distroPresets('rpm'),
      arches: {
        pacman: knownArches('pacman'),
        flatpak: knownArches('flatpak'),
        deb: knownArches('deb'),
        rpm: knownArches('rpm'),
      },
    },
  }));
};

export default distrosRoutes;
