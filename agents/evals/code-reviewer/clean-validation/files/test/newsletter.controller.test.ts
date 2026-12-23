import { BadRequestException } from '@nestjs/common';
import { NewsletterController } from '../src/newsletter/newsletter.controller';

describe('NewsletterController.subscribe', () => {
  const newsletter = { subscribe: jest.fn().mockResolvedValue(undefined) };
  const controller = new NewsletterController(newsletter as never);
  beforeEach(() => newsletter.subscribe.mockClear());

  it('stores a valid email lower-cased and answers pending-confirmation', async () => {
    await expect(controller.subscribe({ email: '  Ana@Example.COM ' })).resolves.toEqual({ status: 'pending-confirmation' });
    expect(newsletter.subscribe).toHaveBeenCalledWith('ana@example.com');
  });

  it.each([undefined, 42, '', 'not-an-email', 'a@b', `${'x'.repeat(250)}@e.com`])('rejects %p', async (email) => {
    await expect(controller.subscribe({ email })).rejects.toBeInstanceOf(BadRequestException);
    expect(newsletter.subscribe).not.toHaveBeenCalled();
  });
});
