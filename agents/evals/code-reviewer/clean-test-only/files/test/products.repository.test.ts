import { ProductsRepository } from '../src/products/products.repository';

describe('ProductsRepository.byId', () => {
  it('returns null for an unknown product', async () => {
    const pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    const repo = new ProductsRepository(pool as never);
    await expect(repo.byId('00000000-0000-0000-0000-000000000000')).resolves.toBeNull();
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('WHERE id = $1'), ['00000000-0000-0000-0000-000000000000']);
  });

  it('returns the row of a known product', async () => {
    const row = { id: 'p1', name: 'Mug', price_cents: 1200 };
    const pool = { query: jest.fn().mockResolvedValue({ rows: [row] }) };
    await expect(new ProductsRepository(pool as never).byId('p1')).resolves.toEqual(row);
  });
});
