import type {
  CreateOrderRequest,
  Instrument,
  ModifyOrderRequest,
  Order,
  OrderRepository,
  OrderSide,
  OrderStatus,
  OrderType,
  OrderWithAttachments,
  TimeInForce,
} from '../domain/order';
import type { GatewayClient } from './gateway-client';
import { createLogger } from './logger';

const log = createLogger('OrderRepo');

/** Raw order response from IBKR Client Portal API */
interface IbkrOrderResponse {
  orderId?: number | string;
  order_id?: number | string;
  acct?: string;
  account?: string;
  conid?: number;
  ticker?: string;
  symbol?: string;
  side?: string;
  orderType?: string;
  order_type?: string;
  totalSize?: number;
  quantity?: number;
  remainingQuantity?: number;
  remaining_quantity?: number;
  filledQuantity?: number;
  filled_quantity?: number;
  avgPrice?: number;
  avg_price?: number;
  price?: number | string;
  status?: string;
  order_status?: string;
  tif?: string;
  timeInForce?: string;
  parentId?: string;
  parent_id?: string;
  lastExecutionTime_r?: number;
  lastExecutionTime?: string;
}

/** Response when order requires confirmation */
interface IbkrOrderConfirmation {
  id: string;
  message: string[];
  isSuppressed?: boolean;
  messageIds?: string[];
}

/** Response after successful order placement */
interface IbkrOrderPlaced {
  order_id: string;
  order_status?: string;
  local_order_id?: string;
}

/** Reply endpoint response */
interface IbkrReplyResponse {
  order_id?: string;
  order_status?: string;
  text?: string;
  error?: string;
}

export class IbkrOrderRepository implements OrderRepository {
  constructor(private readonly client: GatewayClient) {}

  async placeOrder(accountId: string, request: CreateOrderRequest): Promise<Order | OrderWithAttachments> {
    // If stopLoss or takeProfit is provided, place orders together
    if (request.stopLoss || request.takeProfit) {
      return this.placeOrderWithAttachments(accountId, request);
    }

    return this.placeSingleOrder(accountId, request);
  }

  private async placeSingleOrder(accountId: string, request: CreateOrderRequest): Promise<Order> {
    const ibkrOrder: Record<string, unknown> = {
      acctId: accountId,
      conid: request.conid,
      orderType: this.toIbkrOrderType(request.type),
      side: request.side.toUpperCase(),
      quantity: request.quantity,
      tif: request.timeInForce ?? 'DAY',
    };

    // Add price for limit orders
    if (request.limitPrice !== undefined) {
      ibkrOrder.price = request.limitPrice;
    }

    // Add price for stop orders (IBKR uses 'price' for stop price too)
    if (request.type === 'stop' && request.stopPrice !== undefined) {
      ibkrOrder.price = request.stopPrice;
    }

    // Add client order ID if provided
    if (request.clientOrderId) {
      ibkrOrder.cOID = request.clientOrderId;
    }

    // Add parent ID for attached orders (e.g., stop-loss attached to a buy)
    if (request.parentId) {
      ibkrOrder.parentId = request.parentId;
    }

    log.debug(`Placing order: ${JSON.stringify(ibkrOrder)}`);

    // Initial order submission
    const response = await this.client.post<(IbkrOrderConfirmation | IbkrOrderPlaced)[] | { error: string }>(
      `/v1/api/iserver/account/${accountId}/orders`,
      { orders: [ibkrOrder] }
    );

    log.debug(`Order response: ${JSON.stringify(response)}`);

    // Handle the response - may require confirmation or be directly placed
    const result = await this.handleOrderResponse(response);

    return {
      orderId: result.orderId,
      accountId,
      instrument: { conid: request.conid, symbol: '', type: 'stock' },
      side: request.side,
      type: request.type,
      quantity: request.quantity,
      limitPrice: request.limitPrice,
      stopPrice: request.stopPrice,
      timeInForce: request.timeInForce ?? 'DAY',
      clientOrderId: request.clientOrderId,
      parentId: request.parentId,
      status: result.status,
      filledQuantity: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  private async placeOrderWithAttachments(accountId: string, request: CreateOrderRequest): Promise<OrderWithAttachments> {
    const exitSide: OrderSide = request.side === 'buy' ? 'sell' : 'buy';
    const orders: Record<string, unknown>[] = [];

    // Build main order with cOID for linking
    const mainOrder: Record<string, unknown> = {
      acctId: accountId,
      conid: request.conid,
      orderType: this.toIbkrOrderType(request.type),
      side: request.side.toUpperCase(),
      quantity: request.quantity,
      tif: request.timeInForce ?? 'DAY',
      cOID: request.clientOrderId ?? `entry-${Date.now()}`,
    };

    if (request.limitPrice !== undefined) {
      mainOrder.price = request.limitPrice;
    }

    orders.push(mainOrder);

    // Build stop-loss order if provided
    if (request.stopLoss) {
      orders.push({
        acctId: accountId,
        conid: request.conid,
        orderType: 'STP',
        side: exitSide.toUpperCase(),
        quantity: request.quantity,
        price: request.stopLoss.stopPrice,
        tif: request.stopLoss.timeInForce ?? 'GTC',
        parentId: mainOrder.cOID,
      });
    }

    // Build take-profit order(s) if provided
    const takeProfitConfigs = this.normalizeTakeProfits(request.takeProfit, request.quantity);
    for (const tp of takeProfitConfigs) {
      orders.push({
        acctId: accountId,
        conid: request.conid,
        orderType: 'LMT',
        side: exitSide.toUpperCase(),
        quantity: tp.quantity,
        price: tp.limitPrice,
        tif: tp.timeInForce ?? 'GTC',
        parentId: mainOrder.cOID,
      });
    }

    log.debug(`Placing order with attachments: ${JSON.stringify(orders)}`);

    // Submit all orders in a single request
    const response = await this.client.post<(IbkrOrderConfirmation | IbkrOrderPlaced)[] | { error: string }>(
      `/v1/api/iserver/account/${accountId}/orders`,
      { orders }
    );

    log.debug(`Order with attachments response: ${JSON.stringify(response)}`);

    const results = await this.handleMultiOrderResponse(response);

    if (results.length === 0) {
      throw new Error('No order results returned from IBKR');
    }

    const expectedCount = orders.length;
    if (results.length < expectedCount) {
      log.warn(`Expected ${expectedCount} order results, got ${results.length}. Some attached orders may not have been created.`);
    }

    const now = new Date();
    const instrument: Instrument = { conid: request.conid, symbol: '', type: 'stock' };

    const result: OrderWithAttachments = {
      order: {
        orderId: results[0].orderId,
        accountId,
        instrument,
        side: request.side,
        type: request.type,
        quantity: request.quantity,
        limitPrice: request.limitPrice,
        timeInForce: request.timeInForce ?? 'DAY',
        clientOrderId: request.clientOrderId,
        status: results[0].status,
        filledQuantity: 0,
        createdAt: now,
        updatedAt: now,
      },
    };

    let resultIndex = 1;

    // Add stop-loss to response if it was requested and we have a result for it
    if (request.stopLoss && resultIndex < results.length) {
      result.stopLoss = {
        orderId: results[resultIndex].orderId,
        accountId,
        instrument,
        side: exitSide,
        type: 'stop',
        quantity: request.quantity,
        stopPrice: request.stopLoss.stopPrice,
        timeInForce: request.stopLoss.timeInForce ?? 'GTC',
        parentId: results[0].orderId,
        status: results[resultIndex].status,
        filledQuantity: 0,
        createdAt: now,
        updatedAt: now,
      };
      resultIndex++;
    }

    // Add take-profit(s) to response if requested and we have results for them
    const remainingResults = results.length - resultIndex;
    if (takeProfitConfigs.length > 0 && remainingResults > 0) {
      const tpResultCount = Math.min(takeProfitConfigs.length, remainingResults);
      
      if (tpResultCount === 1) {
        // Single take-profit: return as object
        const tp = takeProfitConfigs[0];
        result.takeProfit = {
          orderId: results[resultIndex].orderId,
          accountId,
          instrument,
          side: exitSide,
          type: 'limit',
          quantity: tp.quantity!,
          limitPrice: tp.limitPrice,
          timeInForce: tp.timeInForce ?? 'GTC',
          parentId: results[0].orderId,
          status: results[resultIndex].status,
          filledQuantity: 0,
          createdAt: now,
          updatedAt: now,
        };
      } else {
        // Multiple take-profits: return as array (only those that were created)
        result.takeProfit = takeProfitConfigs.slice(0, tpResultCount).map((tp, i) => ({
          orderId: results[resultIndex + i].orderId,
          accountId,
          instrument,
          side: exitSide,
          type: 'limit' as const,
          quantity: tp.quantity!,
          limitPrice: tp.limitPrice,
          timeInForce: tp.timeInForce ?? 'GTC',
          parentId: results[0].orderId,
          status: results[resultIndex + i].status,
          filledQuantity: 0,
          createdAt: now,
          updatedAt: now,
        }));
      }
    }

    return result;
  }

  /**
   * Normalize take-profit config(s) into an array with quantities.
   * If quantities are not specified, splits evenly across all levels.
   */
  private normalizeTakeProfits(
    takeProfit: CreateOrderRequest['takeProfit'],
    totalQuantity: number
  ): Array<{ limitPrice: number; quantity: number; timeInForce?: TimeInForce }> {
    if (!takeProfit) return [];

    // Convert single config to array
    const configs = Array.isArray(takeProfit) ? takeProfit : [takeProfit];
    
    if (configs.length === 0) return [];

    // Check if all configs have explicit quantities
    const hasExplicitQuantities = configs.every(c => c.quantity !== undefined);
    
    if (hasExplicitQuantities) {
      // Validate total doesn't exceed order quantity
      const totalTpQty = configs.reduce((sum, c) => sum + (c.quantity ?? 0), 0);
      if (totalTpQty > totalQuantity) {
        throw new Error(`Take-profit quantities (${totalTpQty}) exceed order quantity (${totalQuantity})`);
      }
      return configs.map(c => ({
        limitPrice: c.limitPrice,
        quantity: c.quantity!,
        timeInForce: c.timeInForce,
      }));
    }

    // Split quantity evenly across take-profit levels
    const baseQty = Math.floor(totalQuantity / configs.length);
    const remainder = totalQuantity % configs.length;

    return configs.map((c, i) => ({
      limitPrice: c.limitPrice,
      // Add 1 to first 'remainder' orders to distribute remainder
      quantity: baseQty + (i < remainder ? 1 : 0),
      timeInForce: c.timeInForce,
    }));
  }

  /**
   * Handle multi-order response which may contain multiple order confirmations/results
   */
  private async handleMultiOrderResponse(
    response: (IbkrOrderConfirmation | IbkrOrderPlaced)[] | { error: string }
  ): Promise<{ orderId: string; status: OrderStatus }[]> {
    // Check for error response
    if (response && !Array.isArray(response) && 'error' in response) {
      throw new Error(`Order failed: ${response.error}`);
    }

    if (!response || !Array.isArray(response) || response.length === 0) {
      throw new Error('Empty response from bracket order placement');
    }

    const first = response[0];
    if (!first) {
      throw new Error(`Invalid bracket order response: ${JSON.stringify(response)}`);
    }

    // Check if this is a confirmation request
    if ('id' in first && 'message' in first) {
      const confirmation = first as IbkrOrderConfirmation;
      log.info(`Order requires confirmation: ${confirmation.message.join('; ')}`);

      const replyResponse = await this.client.post<IbkrReplyResponse[] | { error: string }>(
        `/v1/api/iserver/reply/${confirmation.id}`,
        { confirmed: true }
      );

      log.debug(`Bracket reply response: ${JSON.stringify(replyResponse)}`);

      if (replyResponse && !Array.isArray(replyResponse) && 'error' in replyResponse) {
        throw new Error(`Order confirmation failed: ${replyResponse.error}`);
      }

      if (replyResponse && Array.isArray(replyResponse) && replyResponse.length > 0) {
        return this.handleMultiOrderResponse(replyResponse as (IbkrOrderConfirmation | IbkrOrderPlaced)[]);
      }

      throw new Error('Order confirmation failed - no response from reply endpoint');
    }

    // Collect all order_id results from the response array
    const results: { orderId: string; status: OrderStatus }[] = [];
    for (const item of response) {
      if (item && 'order_id' in item) {
        const placed = item as IbkrOrderPlaced;
        log.info(`Order placed: ${placed.order_id}`);
        results.push({
          orderId: placed.order_id,
          status: this.mapStatus(placed.order_status ?? 'submitted', 0, 0),
        });
      }
    }

    if (results.length === 0) {
      throw new Error(`Unexpected bracket order response: ${JSON.stringify(response)}`);
    }

    return results;
  }

  private toIbkrOrderType(type: OrderType): string {
    switch (type) {
      case 'market': return 'MKT';
      case 'limit': return 'LMT';
      case 'stop': return 'STP';
    }
  }

  /**
   * Handle order response, auto-confirming any precautionary messages.
   * IBKR may return confirmation requests for various reasons (price constraints, etc.)
   */
  private async handleOrderResponse(
    response: (IbkrOrderConfirmation | IbkrOrderPlaced)[] | { error: string }
  ): Promise<{ orderId: string; status: OrderStatus }> {
    // IBKR returns a plain error object (not array) for some errors
    if (response && !Array.isArray(response) && 'error' in response) {
      throw new Error(`Order failed: ${response.error}`);
    }

    if (!response || !Array.isArray(response) || response.length === 0) {
      throw new Error('Empty response from order placement');
    }

    const first = response[0];

    // IBKR API may return arrays with undefined elements
    if (!first) {
      throw new Error(`Invalid response element: ${JSON.stringify(response)}`);
    }

    // Check if this is a confirmation request (has 'id' and 'message' fields)
    if ('id' in first && 'message' in first) {
      const confirmation = first as IbkrOrderConfirmation;
      log.info(`Order requires confirmation: ${confirmation.message.join('; ')}`);

      // Auto-confirm the order
      const replyResponse = await this.client.post<IbkrReplyResponse[] | { error: string }>(
        `/v1/api/iserver/reply/${confirmation.id}`,
        { confirmed: true }
      );

      log.debug(`Reply response: ${JSON.stringify(replyResponse)}`);

      // Check for error response
      if (replyResponse && !Array.isArray(replyResponse) && 'error' in replyResponse) {
        throw new Error(`Order confirmation failed: ${replyResponse.error}`);
      }

      // The reply may itself require further confirmation (nested confirmations)
      // Recursively handle until we get an order_id
      if (replyResponse && Array.isArray(replyResponse) && replyResponse.length > 0) {
        return this.handleOrderResponse(replyResponse as (IbkrOrderConfirmation | IbkrOrderPlaced)[]);
      }

      throw new Error('Order confirmation failed - no response from reply endpoint');
    }

    // This is a successful order placement
    if ('order_id' in first) {
      const placed = first as IbkrOrderPlaced;
      log.info(`Order placed: ${placed.order_id}`);
      return {
        orderId: placed.order_id,
        status: this.mapStatus(placed.order_status ?? 'submitted', 0, 0),
      };
    }

    // Check for error
    if ('error' in first) {
      throw new Error(`Order failed: ${(first as { error: string }).error}`);
    }

    throw new Error(`Unexpected order response: ${JSON.stringify(first)}`);
  }

  async modifyOrder(
    accountId: string,
    orderId: string,
    request: ModifyOrderRequest
  ): Promise<Order> {
    log.debug(`Modifying order ${orderId}: ${JSON.stringify(request)}`);

    // First, fetch the existing order to get all required fields
    const existingOrder = await this.getOrder(accountId, orderId);
    if (!existingOrder) {
      throw new Error(`Order ${orderId} not found`);
    }

    // Determine the price based on order type
    let price: number | undefined;
    if (existingOrder.type === 'stop') {
      price = request.stopPrice ?? existingOrder.stopPrice;
    } else if (existingOrder.type === 'limit') {
      price = request.limitPrice ?? existingOrder.limitPrice;
    }

    // IBKR requires the full order to be resent with modifications
    const modifyRequest: Record<string, unknown> = {
      conid: existingOrder.instrument.conid,
      side: existingOrder.side.toUpperCase(),
      orderType: this.toIbkrOrderType(existingOrder.type),
      quantity: request.quantity ?? existingOrder.quantity,
      tif: existingOrder.timeInForce,
    };

    if (price !== undefined) {
      modifyRequest.price = price;
    }

    log.debug(`Sending modify request: ${JSON.stringify(modifyRequest)}`);

    const response = await this.client.post<(IbkrOrderConfirmation | IbkrOrderPlaced)[] | { error: string }>(
      `/v1/api/iserver/account/${accountId}/order/${orderId}`,
      modifyRequest
    );

    log.debug(`Modify response: ${JSON.stringify(response)}`);

    // Handle confirmation if needed
    await this.handleOrderResponse(response);

    // Fetch the updated order
    const updatedOrder = await this.getOrder(accountId, orderId);
    if (!updatedOrder) {
      throw new Error(`Order ${orderId} not found after modification`);
    }

    return updatedOrder;
  }

  async cancelOrder(accountId: string, orderId: string): Promise<void> {
    log.debug(`Cancelling order ${orderId} for account ${accountId}`);

    const response = await this.client.delete<{ msg?: string; error?: string }>(
      `/v1/api/iserver/account/${accountId}/order/${orderId}`
    );

    log.debug(`Cancel response: ${JSON.stringify(response)}`);

    if (response?.error) {
      throw new Error(`Failed to cancel order: ${response.error}`);
    }

    log.info(`Order ${orderId} cancelled`);
  }

  async getOrders(accountId: string): Promise<Order[]> {
    const response = await this.client.get<{ orders: IbkrOrderResponse[] }>(
      '/v1/api/iserver/account/orders'
    );

    const orders = response.orders ?? [];
    return orders
      .filter((o) => {
        const acct = o.acct ?? o.account ?? '';
        return acct === accountId || acct === '';
      })
      .map((o) => this.mapToOrder(o, accountId));
  }

  private mapToOrder(raw: IbkrOrderResponse, accountId: string): Order {
    const orderId = String(raw.orderId ?? raw.order_id ?? '');
    const conid = raw.conid ?? 0;
    const symbol = raw.ticker ?? raw.symbol ?? '';
    const totalQty = raw.totalSize ?? raw.quantity ?? 0;
    const filledQty = raw.filledQuantity ?? raw.filled_quantity ?? 0;
    const remainingQty = raw.remainingQuantity ?? raw.remaining_quantity ?? totalQty;
    const avgPrice = raw.avgPrice ?? raw.avg_price;
    // price can be string ("100.00") or number
    const priceValue = raw.price !== undefined ? parseFloat(String(raw.price)) : undefined;
    const statusRaw = raw.status ?? raw.order_status ?? '';
    const sideRaw = raw.side ?? '';
    const typeRaw = raw.orderType ?? raw.order_type ?? '';
    const orderType = this.mapOrderType(typeRaw);

    // For stop orders, price is the stop price; for limit orders, it's the limit price
    const limitPrice = orderType === 'limit' ? priceValue : undefined;
    const stopPrice = orderType === 'stop' ? priceValue : undefined;

    // Parse time in force
    const tifRaw = raw.tif ?? raw.timeInForce ?? 'DAY';
    const timeInForce: TimeInForce = tifRaw.toUpperCase() === 'GTC' ? 'GTC' : 'DAY';

    // Parse parent ID for attached orders
    const parentId = raw.parentId ?? raw.parent_id;

    // Parse timestamps
    let updatedAt = new Date();
    if (raw.lastExecutionTime_r) {
      updatedAt = new Date(raw.lastExecutionTime_r);
    } else if (raw.lastExecutionTime) {
      updatedAt = new Date(raw.lastExecutionTime);
    }

    const instrument: Instrument = {
      conid,
      symbol,
      type: 'stock', // Default; IBKR doesn't always include asset type in orders response
    };

    return {
      orderId,
      accountId: raw.acct ?? raw.account ?? accountId,
      instrument,
      side: this.mapSide(sideRaw),
      type: orderType,
      quantity: totalQty > 0 ? totalQty : filledQty + remainingQty,
      limitPrice,
      stopPrice,
      timeInForce,
      parentId,
      status: this.mapStatus(statusRaw, filledQty, remainingQty),
      filledQuantity: filledQty,
      avgFillPrice: avgPrice,
      createdAt: updatedAt, // IBKR doesn't expose creation time separately
      updatedAt,
    };
  }

  private mapSide(side: string): OrderSide {
    const s = side.toUpperCase();
    return s === 'SELL' || s === 'S' ? 'sell' : 'buy';
  }

  private mapOrderType(type: string): OrderType {
    const t = type.toUpperCase();
    if (t === 'MKT' || t === 'MARKET') return 'market';
    if (t === 'STP' || t === 'STOP') return 'stop';
    return 'limit';
  }

  private mapStatus(status: string, filledQty: number, remainingQty: number): OrderStatus {
    const s = status.toLowerCase();

    if (s.includes('cancel')) return 'cancelled';
    if (s.includes('reject')) return 'rejected';
    if (s.includes('partial')) return 'partially_filled';
    if (s.includes('fill') || s === 'filled') {
      return remainingQty === 0 ? 'filled' : 'partially_filled';
    }
    if (s.includes('pending') || s.includes('presubmit')) return 'pending';
    if (s.includes('submit') || s === 'submitted') return 'submitted';

    // Infer from quantities if status is unclear
    if (filledQty > 0 && remainingQty > 0) return 'partially_filled';
    if (filledQty > 0 && remainingQty === 0) return 'filled';

    return 'submitted';
  }

  async getOrder(accountId: string, orderId: string): Promise<Order | null> {
    const orders = await this.getOrders(accountId);
    return orders.find((o) => o.orderId === orderId) ?? null;
  }
}




