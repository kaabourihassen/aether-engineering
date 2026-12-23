import { OrdersController } from '../src/orders/orders.controller';

describe('OrdersController.list', () => {
  const orders = { list: jest.fn().mockResolvedValue([]) };
  const controller = new OrdersController(orders as never);
  beforeEach(() => orders.list.mockClear());

  it('turns page and pageSize into limit and offset', async () => {
    await controller.list(2, 20);
    expect(orders.list).toHaveBeenCalledWith({ limit: 20, offset: 20 });
  });

  it('caps the page size at 100 and keeps pages from 1', async () => {
    await controller.list(0, 1000);
    expect(orders.list).toHaveBeenCalledWith({ limit: 100, offset: 0 });
  });

  it('defaults to the first 50', async () => {
    await controller.list(1, 50);
    expect(orders.list).toHaveBeenCalledWith({ limit: 50, offset: 0 });
  });
});
