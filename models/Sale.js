const mongoose = require('mongoose');

const saleItemSchema = new mongoose.Schema({
    productId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Product',
        required: true
    },
    productName: String,
    quantity: {
        type: Number,
        required: true,
        min: 1
    },
    unitPrice: {
        type: Number,
        required: true
    },
    total: {
        type: Number,
        required: true
    }
});

const saleSchema = new mongoose.Schema({
    items: [saleItemSchema],
    subtotal: {
        type: Number,
        required: true
    },
    discount: {
        type: Number,
        default: 0
    },
    tax: {
        type: Number,
        default: 0
    },
    total: {
        type: Number,
        required: true
    },
    paymentMethod: {
        type: String,
        enum: ['cash', 'card', 'digital'],
        default: 'cash'
    },
    status: {
        type: String,
        enum: ['completed', 'voided', 'returned'],
        default: 'completed'
    },
    voidedAt: Date,
    returnedAt: Date,
    refundTotal: {
        type: Number,
        default: 0
    },
    returnItems: [{
        productId: mongoose.Schema.Types.ObjectId,
        productName: String,
        quantity: Number,
        unitPrice: Number,
        total: Number
    }],
    customerName: {
        type: String,
        default: 'عميل'
    },
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    branchId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Branch'
    }
}, {
    timestamps: true
});

module.exports = mongoose.model('Sale', saleSchema);
