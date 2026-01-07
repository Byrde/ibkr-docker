export type OrderSide = 'buy' | 'sell';
export type OrderType = 'market' | 'limit' | 'stop';
export type OrderStatus = 'pending' | 'submitted' | 'filled' | 'partially_filled' | 'cancelled' | 'rejected';
export type TimeInForce = 'DAY' | 'GTC';

export interface Instrument {
  conid: number;
  symbol: string;
  type: 'stock' | 'option' | 'future' | 'forex' | 'other';
  exchange?: string;
  currency?: string;
}

export interface Order {
  orderId: string;
  accountId: string;
  instrument: Instrument;
  side: OrderSide;
  type: OrderType;
  quantity: number;
  limitPrice?: number;
  stopPrice?: number;
  timeInForce: TimeInForce;
  parentId?: string;
  clientOrderId?: string;
  status: OrderStatus;
  filledQuantity: number;
  avgFillPrice?: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface StopLossConfig {
  stopPrice: number;
  timeInForce?: TimeInForce;
}

export interface TakeProfitConfig {
  limitPrice: number;
  /** Quantity for this take-profit level. If not specified, quantity is split evenly across all take-profits. */
  quantity?: number;
  timeInForce?: TimeInForce;
}

export interface CreateOrderRequest {
  conid: number;
  side: OrderSide;
  type: OrderType;
  quantity: number;
  limitPrice?: number;
  stopPrice?: number;
  timeInForce?: TimeInForce;
  clientOrderId?: string;
  parentId?: string;
  /** Optional attached stop-loss order */
  stopLoss?: StopLossConfig;
  /** Optional attached take-profit order(s). Can be a single config or array for multiple levels. */
  takeProfit?: TakeProfitConfig | TakeProfitConfig[];
}

export interface ModifyOrderRequest {
  quantity?: number;
  limitPrice?: number;
  stopPrice?: number;
}

/** Response when order includes attached orders (stop-loss and/or take-profit) */
export interface OrderWithAttachments {
  order: Order;
  stopLoss?: Order;
  /** Take-profit order(s). Array when multiple levels are specified. */
  takeProfit?: Order | Order[];
}

export interface OrderRepository {
  placeOrder(accountId: string, request: CreateOrderRequest): Promise<Order | OrderWithAttachments>;
  modifyOrder(accountId: string, orderId: string, request: ModifyOrderRequest): Promise<Order>;
  cancelOrder(accountId: string, orderId: string): Promise<void>;
  getOrders(accountId: string): Promise<Order[]>;
  getOrder(accountId: string, orderId: string): Promise<Order | null>;
}













