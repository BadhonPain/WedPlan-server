import crypto from 'node:crypto'
import cors from 'cors'
import 'dotenv/config'
import express from 'express'
import { MongoClient, ObjectId } from 'mongodb'
import multer from 'multer'
import Stripe from 'stripe'
import { createRemoteJWKSet, jwtVerify } from 'jose'

const app = express()
const port = Number(process.env.PORT || 5000)
const clientUrl = process.env.CLIENT_URL || 'http://localhost:3000'
const authUrl = process.env.BETTER_AUTH_URL || clientUrl
const authIssuer = new URL(authUrl).origin
const authAudience = process.env.BETTER_AUTH_JWT_AUDIENCE || 'wedplan-api'
const databaseName = process.env.MONGODB_DATABASE || 'wedplan-db'
const mongoUri =
  process.env.MONGODB_URI ||
  (process.env.DB_USER && process.env.DB_PASSWORD
    ? `mongodb+srv://${encodeURIComponent(process.env.DB_USER)}:${encodeURIComponent(process.env.DB_PASSWORD)}@cluster0.kctcobi.mongodb.net/`
    : undefined)

if (!mongoUri) {
  throw new Error('Configure MONGODB_URI or both DB_USER and DB_PASSWORD.')
}

const mongoClient = new MongoClient(mongoUri)
let db
let jwks
let databasePromise
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 },
})

app.use(
  cors({
    origin: clientUrl,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Stripe-Signature'],
  }),
)

app.use(async (_req, _res, next) => {
  try {
    await initializeDatabase()
    next()
  } catch (error) {
    next(error)
  }
})

app.post(
  '/api/stripe/webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    const stripe = getStripe()
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET
    if (!stripe || !webhookSecret) {
      return res.status(503).json({ error: 'Stripe webhooks are not configured.' })
    }

    let event
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        req.headers['stripe-signature'],
        webhookSecret,
      )
    } catch (error) {
      console.error('Invalid Stripe webhook signature:', error.message)
      return res.status(400).json({ error: 'Invalid webhook signature.' })
    }

    try {
      if (event.type === 'checkout.session.completed') {
        const session = event.data.object
        if (session.mode === 'subscription' && session.payment_status === 'paid') {
          await activateSubscription(session)
        }
      } else if (event.type === 'customer.subscription.deleted') {
        const subscription = event.data.object
        const vendorId = subscription.metadata?.vendorId
        if (vendorId) {
          await db.collection('user').updateOne(
            { _id: mongoIdFilter(vendorId), subscriptionPlan: 'premium' },
            {
              $set: {
                subscriptionPlan: 'free',
                subscriptionExpiresAt: new Date(subscription.current_period_end * 1000),
              },
            },
          )
        }
      }

      return res.json({ received: true })
    } catch (error) {
      console.error('Failed to process Stripe webhook:', error)
      return res.status(500).json({ error: 'Webhook processing failed.' })
    }
  },
)

app.use(express.json({ limit: '1mb' }))

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' })
})

app.get('/', (_req, res) => {
  res.send('Welcome to WedPlan!')
})

app.get('/api/services', async (req, res, next) => {
  try {
    const query = { status: 'approved', isActive: true }
    const search = stringParam(req.query.search)
    const category = stringParam(req.query.category)
    const location = stringParam(req.query.location)
    const minPrice = numberParam(req.query.minPrice)
    const maxPrice = numberParam(req.query.maxPrice)
    const sort = stringParam(req.query.sort) || 'featured'

    if (req.query.minPrice !== undefined && minPrice === undefined) {
      return res.status(400).json({ error: 'Minimum price must be a non-negative number.' })
    }
    if (req.query.maxPrice !== undefined && maxPrice === undefined) {
      return res.status(400).json({ error: 'Maximum price must be a non-negative number.' })
    }
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
      return res.status(400).json({ error: 'Minimum price cannot be greater than maximum price.' })
    }
    if (!['featured', 'newest', 'price-asc', 'price-desc'].includes(sort)) {
      return res.status(400).json({ error: 'Choose a supported service sort order.' })
    }
    if (search) query.serviceName = { $regex: escapeRegex(search), $options: 'i' }
    if (category) query.category = category
    if (location) query.location = { $regex: escapeRegex(location), $options: 'i' }
    if (minPrice !== undefined || maxPrice !== undefined) {
      query.price = {}
      if (minPrice !== undefined) query.price.$gte = minPrice
      if (maxPrice !== undefined) query.price.$lte = maxPrice
    }

    const sortField = sort === 'price-asc' || sort === 'price-desc' ? 'price' : 'createdAt'
    const direction = sort === 'price-asc' ? 1 : -1
    const sortOrder =
      sort === 'featured'
        ? { premiumVendor: -1, createdAt: -1 }
        : { [sortField]: direction }
    const services = await db
      .collection('services')
      .aggregate([
        { $match: query },
        {
          $lookup: {
            from: 'user',
            let: { vendorId: '$vendorId' },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $or: [
                      { $eq: ['$_id', '$$vendorId'] },
                      {
                        $eq: [
                          '$_id',
                          { $convert: { input: '$$vendorId', to: 'objectId', onError: null, onNull: null } },
                        ],
                      },
                    ],
                  },
                },
              },
              { $project: { subscriptionPlan: 1 } },
            ],
            as: 'vendorPlan',
          },
        },
        {
          $set: {
            premiumVendor: {
              $eq: [{ $arrayElemAt: ['$vendorPlan.subscriptionPlan', 0] }, 'premium'],
            },
          },
        },
        { $sort: sortOrder },
        { $limit: 60 },
        { $unset: ['vendorPlan', 'premiumVendor'] },
      ])
      .toArray()

    return res.json({ services: await addVendorDetails(services) })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/services/:id', authenticate, async (req, res, next) => {
  try {
    const service = await db.collection('services').findOne({
      _id: req.params.id,
      status: 'approved',
      isActive: true,
    })
    if (!service) return res.status(404).json({ error: 'Service not found.' })

    const [result] = await addVendorDetails([service])
    return res.json({ service: result })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/dashboard/summary', authenticate, async (req, res, next) => {
  try {
    const { user } = req
    if (user.role === 'vendor') {
      const [totalServices, activeServices, pendingBookings, acceptedBookings] =
        await Promise.all([
          db.collection('services').countDocuments({ vendorId: user._id }),
          db.collection('services').countDocuments({
            vendorId: user._id,
            status: 'approved',
            isActive: true,
          }),
          db.collection('bookings').countDocuments({ vendorId: user._id, status: 'pending' }),
          db.collection('bookings').countDocuments({ vendorId: user._id, status: 'accepted' }),
        ])
      await Promise.all([
        db.collection('user').updateMany({ role: { $exists: false } }, { $set: { role: 'customer' } }),
        db.collection('user').updateMany({ isBlocked: { $exists: false } }, { $set: { isBlocked: false } }),
        db.collection('user').updateMany({ subscriptionPlan: { $exists: false } }, { $set: { subscriptionPlan: 'free' } }),
      ])
      return res.json({
        summary: {
          totalServices,
          activeServices,
          pendingBookings,
          acceptedBookings,
          subscriptionPlan: user.subscriptionPlan || 'free',
        },
      })
    }

    if (user.role === 'customer') {
      const [totalBookings, pendingBookings, acceptedBookings, rejectedBookings] =
        await Promise.all(
          ['all', 'pending', 'accepted', 'rejected'].map((status) =>
            db
              .collection('bookings')
              .countDocuments(status === 'all' ? { customerId: user._id } : { customerId: user._id, status }),
          ),
        )
      return res.json({ summary: { totalBookings, pendingBookings, acceptedBookings, rejectedBookings } })
    }

    if (user.role !== 'admin') {
      return res.status(403).json({ error: 'You do not have permission to access this dashboard.' })
    }

    const [totalUsers, vendors, customers, totalServices, pendingServices, totalTransactions] =
      await Promise.all([
        db.collection('user').countDocuments({}),
        db.collection('user').countDocuments({ role: 'vendor' }),
        db.collection('user').countDocuments({ role: 'customer' }),
        db.collection('services').countDocuments({}),
        db.collection('services').countDocuments({ status: 'pending' }),
        db.collection('transactions').countDocuments({}),
      ])
    return res.json({
      summary: { totalUsers, vendors, customers, totalServices, pendingServices, totalTransactions },
    })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/vendor/services', authenticate, requireRole('vendor'), async (req, res, next) => {
  try {
    const services = await db
      .collection('services')
      .find({ vendorId: req.user._id })
      .sort({ createdAt: -1 })
      .toArray()
    return res.json({ services })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/services', authenticate, requireRole('vendor'), async (req, res, next) => {
  try {
    const { serviceName, category, description, price, location, images } = req.body
    const validationError = validateService({ serviceName, category, description, price, location, images })
    if (validationError) return res.status(400).json({ error: validationError })

    const service = {
      _id: crypto.randomUUID(),
      vendorId: req.user._id,
      serviceName: serviceName.trim(),
      category,
      description: description.trim(),
      price: Number(price),
      location: location.trim(),
      images: normalizeImages(images),
      status: 'pending',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    await db.collection('services').insertOne(service)
    return res.status(201).json({ service })
  } catch (error) {
    return next(error)
  }
})

app.patch('/api/services/:id', authenticate, requireRole('vendor'), async (req, res, next) => {
  try {
    const service = await db.collection('services').findOne({
      _id: req.params.id,
      vendorId: req.user._id,
    })
    if (!service) return res.status(404).json({ error: 'Service not found.' })

    const updates = {}
    for (const key of ['serviceName', 'category', 'description', 'location']) {
      if (typeof req.body[key] === 'string') updates[key] = req.body[key].trim()
    }
    if (req.body.price !== undefined) {
      const price = Number(req.body.price)
      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({ error: 'Enter a valid service price.' })
      }
      updates.price = price
    }
    if (req.body.images !== undefined) updates.images = normalizeImages(req.body.images)
    if (req.body.isActive !== undefined) {
      if (typeof req.body.isActive !== 'boolean') {
        return res.status(400).json({ error: 'Availability must be true or false.' })
      }
      if (req.body.isActive && service.status === 'approved' && req.user.subscriptionPlan !== 'premium') {
        const activeCount = await db.collection('services').countDocuments({
          vendorId: req.user._id,
          status: 'approved',
          isActive: true,
          _id: { $ne: service._id },
        })
        if (activeCount >= 3) {
          return res.status(409).json({ error: 'Free vendors can have up to 3 active services. Upgrade to Premium to activate more.' })
        }
      }
      updates.isActive = req.body.isActive
    }
    const validationError = validateService({ ...service, ...updates })
    if (validationError) return res.status(400).json({ error: validationError })
    updates.updatedAt = new Date()

    await db.collection('services').updateOne({ _id: service._id }, { $set: updates })
    return res.json({ service: { ...service, ...updates } })
  } catch (error) {
    return next(error)
  }
})

app.delete('/api/services/:id', authenticate, requireRole('vendor'), async (req, res, next) => {
  try {
    const result = await db.collection('services').deleteOne({
      _id: req.params.id,
      vendorId: req.user._id,
    })
    if (!result.deletedCount) return res.status(404).json({ error: 'Service not found.' })
    return res.status(204).end()
  } catch (error) {
    return next(error)
  }
})

app.get('/api/bookings', authenticate, async (req, res, next) => {
  try {
    const query =
      req.user.role === 'vendor'
        ? { vendorId: req.user._id }
        : req.user.role === 'customer'
          ? { customerId: req.user._id }
          : null
    if (!query) return res.status(403).json({ error: 'Admins do not have customer bookings.' })

    const bookings = await db.collection('bookings').find(query).sort({ createdAt: -1 }).toArray()
    return res.json({ bookings: await addBookingDetails(bookings) })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/bookings', authenticate, requireRole('customer'), async (req, res, next) => {
  try {
    const { serviceId, eventDate, eventLocation, message = '' } = req.body
    if (
      typeof serviceId !== 'string' ||
      typeof eventDate !== 'string' ||
      typeof eventLocation !== 'string' ||
      !eventLocation.trim() ||
      typeof message !== 'string'
    ) {
      return res.status(400).json({ error: 'Service, event date, and event location are required.' })
    }
    const date = new Date(eventDate)
    if (!Number.isFinite(date.getTime()) || date < new Date(new Date().toDateString())) {
      return res.status(400).json({ error: 'Choose a valid future event date.' })
    }

    const service = await db.collection('services').findOne({
      _id: serviceId,
      status: 'approved',
      isActive: true,
    })
    if (!service) return res.status(404).json({ error: 'This service is not available for booking.' })
    if (service.vendorId === req.user._id) {
      return res.status(403).json({ error: 'You cannot book your own service.' })
    }

    const duplicate = await db.collection('bookings').findOne({
      serviceId,
      customerId: req.user._id,
      eventDate: date,
      status: { $in: ['pending', 'accepted'] },
    })
    if (duplicate) {
      return res.status(409).json({ error: 'You already have an active request for this service and date.' })
    }

    const booking = {
      _id: crypto.randomUUID(),
      serviceId,
      vendorId: service.vendorId,
      customerId: req.user._id,
      eventDate: date,
      eventLocation: eventLocation.trim(),
      message: String(message).trim().slice(0, 2000),
      status: 'pending',
      createdAt: new Date(),
    }
    await db.collection('bookings').insertOne(booking)
    return res.status(201).json({ booking })
  } catch (error) {
    return next(error)
  }
})

app.patch('/api/bookings/:id', authenticate, async (req, res, next) => {
  try {
    const booking = await db.collection('bookings').findOne({ _id: req.params.id })
    if (!booking) return res.status(404).json({ error: 'Booking not found.' })
    if (booking.status !== 'pending') {
      return res.status(409).json({ error: 'Only pending booking requests can be changed.' })
    }

    const isVendorAction = req.user.role === 'vendor' && booking.vendorId === req.user._id
    const isCustomerCancel =
      req.user.role === 'customer' &&
      booking.customerId === req.user._id &&
      req.body.status === 'cancelled'
    if (!isVendorAction && !isCustomerCancel) {
      return res.status(403).json({ error: 'You cannot update this booking.' })
    }
    if (isVendorAction && !['accepted', 'rejected'].includes(req.body.status)) {
      return res.status(400).json({ error: 'Choose accepted or rejected.' })
    }
    const status = isCustomerCancel ? 'cancelled' : req.body.status
    await db.collection('bookings').updateOne({ _id: booking._id }, { $set: { status } })
    return res.json({ booking: { ...booking, status } })
  } catch (error) {
    return next(error)
  }
})

app.patch('/api/profile', authenticate, async (req, res, next) => {
  try {
    if (!['customer', 'vendor'].includes(req.user.role)) {
      return res.status(403).json({ error: 'This profile cannot be edited.' })
    }
    const updates = {}
    if (typeof req.body.name === 'string' && req.body.name.trim()) {
      updates.name = req.body.name.trim().slice(0, 100)
    }
    if (typeof req.body.image === 'string') {
      const image = req.body.image.trim()
      if (image) {
        try {
          const parsed = new URL(image)
          if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported protocol')
        } catch {
          return res.status(400).json({ error: 'Profile images must use a valid HTTP or HTTPS URL.' })
        }
      }
      updates.image = image.slice(0, 2048)
    }
    if (req.user.role === 'vendor' && typeof req.body.businessName === 'string') {
      updates.businessName = req.body.businessName.trim().slice(0, 120)
    }
    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'Provide a name, profile image, or business name to update.' })
    }
    await db.collection('user').updateOne({ _id: mongoIdFilter(req.user._id) }, { $set: updates })
    return res.json({ user: { ...req.user, ...updates } })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/admin/users', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const search = stringParam(req.query.search)
    const role = stringParam(req.query.role)
    if (req.query.role !== undefined && !['vendor', 'customer', 'admin'].includes(role)) {
      return res.status(400).json({ error: 'Choose a supported user role.' })
    }
    const query = {}
    if (role && ['vendor', 'customer', 'admin'].includes(role)) query.role = role
    if (search) {
      query.$or = [
        { name: { $regex: escapeRegex(search), $options: 'i' } },
        { email: { $regex: escapeRegex(search), $options: 'i' } },
      ]
    }
    const users = await db
      .collection('user')
      .find(query, { projection: { name: 1, email: 1, image: 1, role: 1, isBlocked: 1, createdAt: 1 } })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray()
    return res.json({ users })
  } catch (error) {
    return next(error)
  }
})

app.patch('/api/admin/users/:id/block', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    if (typeof req.body.isBlocked !== 'boolean') {
      return res.status(400).json({ error: 'isBlocked must be true or false.' })
    }
    if (req.params.id === req.user._id) {
      return res.status(400).json({ error: 'You cannot block your own admin account.' })
    }
    const result = await db.collection('user').updateOne(
      { _id: mongoIdFilter(req.params.id) },
      { $set: { isBlocked: req.body.isBlocked } },
    )
    if (!result.matchedCount) return res.status(404).json({ error: 'User not found.' })
    return res.json({ isBlocked: req.body.isBlocked })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/admin/services', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const query = {}
    const search = stringParam(req.query.search)
    const status = stringParam(req.query.status)
    if (req.query.status !== undefined && !['pending', 'approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'Choose a supported service status.' })
    }
    if (search) {
      query.$or = [
        { serviceName: { $regex: escapeRegex(search), $options: 'i' } },
        { description: { $regex: escapeRegex(search), $options: 'i' } },
        { location: { $regex: escapeRegex(search), $options: 'i' } },
      ]
    }
    if (['pending', 'approved', 'rejected'].includes(status)) query.status = status
    const services = await db.collection('services').find(query).sort({ createdAt: -1 }).limit(200).toArray()
    return res.json({ services: await addVendorDetails(services) })
  } catch (error) {
    return next(error)
  }
})

app.patch('/api/admin/services/:id', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const service = await db.collection('services').findOne({ _id: req.params.id })
    if (!service) return res.status(404).json({ error: 'Service not found.' })

    const updates = {}
    if (req.body.status !== undefined) {
      if (!['approved', 'rejected', 'pending'].includes(req.body.status)) {
        return res.status(400).json({ error: 'Choose a valid service review status.' })
      }
      if (req.body.status === 'approved' && service.status !== 'approved' && service.isActive) {
        const activeCount = await db.collection('services').countDocuments({
          vendorId: service.vendorId,
          status: 'approved',
          isActive: true,
        })
        const vendor = await db.collection('user').findOne({ _id: mongoIdFilter(service.vendorId) })
        if (activeCount >= 3 && vendor?.subscriptionPlan !== 'premium') {
          return res.status(409).json({ error: 'This vendor must upgrade before activating more services.' })
        }
      }
      updates.status = req.body.status
    }
    if (req.body.isActive !== undefined) {
      if (typeof req.body.isActive !== 'boolean') {
        return res.status(400).json({ error: 'Availability must be true or false.' })
      }
      if (req.body.isActive && service.status === 'approved') {
        const activeCount = await db.collection('services').countDocuments({
          vendorId: service.vendorId,
          status: 'approved',
          isActive: true,
          _id: { $ne: service._id },
        })
        const vendor = await db.collection('user').findOne({ _id: mongoIdFilter(service.vendorId) })
        if (activeCount >= 3 && vendor?.subscriptionPlan !== 'premium') {
          return res.status(409).json({ error: 'This vendor must upgrade before activating more services.' })
        }
      }
      updates.isActive = req.body.isActive
    }
    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'Choose a review status or availability value.' })
    }
    updates.updatedAt = new Date()
    await db.collection('services').updateOne({ _id: service._id }, { $set: updates })
    return res.json({ service: { ...service, ...updates } })
  } catch (error) {
    return next(error)
  }
})

app.delete('/api/admin/services/:id', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const result = await db.collection('services').deleteOne({ _id: req.params.id })
    if (!result.deletedCount) return res.status(404).json({ error: 'Service not found.' })
    return res.status(204).end()
  } catch (error) {
    return next(error)
  }
})

app.get('/api/admin/transactions', authenticate, requireRole('admin'), async (_req, res, next) => {
  try {
    const transactions = await db.collection('transactions').find({}).sort({ createdAt: -1 }).limit(200).toArray()
    return res.json({ transactions: await addTransactionDetails(transactions) })
  } catch (error) {
    return next(error)
  }
})

app.post(
  '/api/uploads/images',
  authenticate,
  requireRole('vendor', 'customer'),
  upload.single('image'),
  async (req, res) => {
    const imageKey = process.env.IMGBB_API_KEY
    if (!imageKey) {
      return res.status(503).json({ error: 'Image uploads are not configured on the server.' })
    }
    if (!req.file || !req.file.mimetype.startsWith('image/')) {
      return res.status(400).json({ error: 'Choose an image file under 4 MB.' })
    }

    try {
      const body = new URLSearchParams({
        image: req.file.buffer.toString('base64'),
        name: req.file.originalname.replace(/\.[^.]+$/, '').slice(0, 100),
      })
      const response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(imageKey)}`, {
        method: 'POST',
        body,
      })
      const result = await response.json()
      if (!response.ok || !result.success || !result.data?.url) {
        console.error('ImgBB rejected an image upload:', result.error?.message || response.status)
        return res.status(502).json({ error: 'The image host could not accept this upload.' })
      }
      return res.status(201).json({ url: result.data.url })
    } catch (error) {
      console.error('Image upload failed:', error)
      return res.status(502).json({ error: 'The image host is unavailable.' })
    }
  },
)

app.post('/api/subscriptions/checkout', authenticate, requireRole('vendor'), async (req, res) => {
  const stripe = getStripe()
  const priceId = process.env.STRIPE_PREMIUM_PRICE_ID
  if (!stripe || !priceId) {
    return res.status(503).json({ error: 'Premium checkout is not configured on the server.' })
  }
  if (!process.env.CLIENT_URL) {
    return res.status(503).json({ error: 'Set CLIENT_URL before enabling Stripe Checkout.' })
  }

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: new URL('/payment/success', process.env.CLIENT_URL).toString(),
      cancel_url: new URL('/payment/cancel', process.env.CLIENT_URL).toString(),
      client_reference_id: req.user._id,
      customer_email: req.user.email,
      metadata: { vendorId: req.user._id },
      subscription_data: { metadata: { vendorId: req.user._id } },
    })
    return res.json({ url: session.url })
  } catch (error) {
    console.error('Could not create Stripe Checkout session:', error)
    return res.status(502).json({ error: 'Could not start Premium checkout.' })
  }
})

app.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError) {
    return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
      error: error.code === 'LIMIT_FILE_SIZE' ? 'Image files must be 4 MB or smaller.' : error.message,
    })
  }
  console.error('Unhandled API error:', error)
  return res.status(500).json({ error: 'An unexpected server error occurred.' })
})

async function authenticate(req, res, next) {
  if (!authUrl) {
    return res.status(503).json({ error: 'Authentication is not configured on the server.' })
  }
  const authorization = req.headers.authorization
  if (!authorization?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication is required.' })
  }

  try {
    if (!jwks) {
      const jwksUrl = new URL('/api/auth/jwks', authUrl)
      jwks = createRemoteJWKSet(jwksUrl)
    }
    const { payload } = await jwtVerify(authorization.slice(7), jwks, {
      issuer: authIssuer,
      audience: authAudience,
    })
    if (typeof payload.sub !== 'string') {
      return res.status(401).json({ error: 'Authentication token is invalid.' })
    }

    const user = await db.collection('user').findOne({ _id: mongoIdFilter(payload.sub) })
    if (!user) {
      return res.status(401).json({
        error: 'The authenticated account was not found in the API database. Ensure both apps use the same MongoDB database.',
      })
    }
    if (user.isBlocked) return res.status(403).json({ error: 'This account has been blocked.' })

    req.user = { ...user, _id: payload.sub }
    return next()
  } catch (error) {
    if (error.code === 'ERR_JWT_EXPIRED' || error.code === 'ERR_JWT_INVALID') {
      return res.status(401).json({ error: 'Authentication token is invalid or expired.' })
    }
    if (error.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED') {
      return res.status(401).json({
        error: 'Authentication issuer or audience mismatch. Match BETTER_AUTH_URL and BETTER_AUTH_JWT_AUDIENCE between client and server.',
      })
    }
    if (error.code === 'ERR_JWKS_NO_MATCHING_KEY' || error.code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED') {
      return res.status(401).json({
        error: 'Authentication signing key mismatch. Ensure BETTER_AUTH_URL points to the app that issued this token.',
      })
    }
    if (error.code?.startsWith('ERR_JWT_') || error.code?.startsWith('ERR_JWS_')) {
      return res.status(401).json({ error: 'Authentication token is invalid or expired.' })
    }
    console.error('Authentication key verification is unavailable:', error.code || error.name, error.message)
    return res.status(503).json({ error: 'Could not reach the Better Auth signing keys. Check BETTER_AUTH_URL and try again.' })
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user?.role)) {
      return res.status(403).json({ error: 'You do not have permission to access this resource.' })
    }
    return next()
  }
}

function mongoIdCandidates(ids) {
  return ids.flatMap((id) => {
    if (id instanceof ObjectId) return [id]
    if (typeof id !== 'string') return []
    return /^[a-f\d]{24}$/i.test(id) ? [new ObjectId(id), id] : [id]
  })
}

function mongoIdFilter(id) {
  return { $in: mongoIdCandidates([id]) }
}

async function addVendorDetails(services) {
  const vendorIds = [...new Set(services.map((service) => service.vendorId))]
  const vendors = await db
    .collection('user')
    .find({ _id: { $in: mongoIdCandidates(vendorIds) } }, { projection: { name: 1, image: 1, businessName: 1, role: 1, subscriptionPlan: 1 } })
    .toArray()
  const byId = new Map(vendors.map((vendor) => [vendor._id.toString(), vendor]))
  return services.map((service) => {
    const vendor = byId.get(service.vendorId)
    return {
      ...service,
      vendor: vendor
        ? {
          id: vendor._id,
          name: vendor.businessName || vendor.name,
          image: vendor.image || null,
          isPremium: vendor.subscriptionPlan === 'premium',
        }
        : null,
    }
  })
}

async function addBookingDetails(bookings) {
  const serviceIds = [...new Set(bookings.map((booking) => booking.serviceId))]
  const customerIds = [...new Set(bookings.map((booking) => booking.customerId))]
  const [services, customers] = await Promise.all([
    db.collection('services').find({ _id: { $in: serviceIds } }).toArray(),
    db.collection('user').find({ _id: { $in: mongoIdCandidates(customerIds) } }, { projection: { name: 1, email: 1, image: 1 } }).toArray(),
  ])
  const servicesWithVendors = await addVendorDetails(services)
  const serviceById = new Map(servicesWithVendors.map((service) => [service._id, service]))
  const customerById = new Map(customers.map((customer) => [customer._id.toString(), customer]))
  return bookings.map((booking) => ({
    ...booking,
    service: serviceById.get(booking.serviceId) || null,
    customer: customerById.get(booking.customerId) || null,
  }))
}

async function addTransactionDetails(transactions) {
  const vendorIds = [...new Set(transactions.map((transaction) => transaction.vendorId))]
  const vendors = await db.collection('user').find(
    { _id: { $in: mongoIdCandidates(vendorIds) } },
    { projection: { name: 1, email: 1, businessName: 1 } },
  ).toArray()
  const vendorById = new Map(vendors.map((vendor) => [vendor._id.toString(), vendor]))
  return transactions.map((transaction) => ({
    ...transaction,
    vendor: vendorById.get(transaction.vendorId) || null,
  }))
}

async function activateSubscription(session) {
  const vendorId = session.metadata?.vendorId || session.client_reference_id
  if (!vendorId) throw new Error('Checkout session has no vendor ID.')
  const subscriptionId = typeof session.subscription === 'string' ? session.subscription : null
  const stripe = getStripe()
  const subscription = subscriptionId ? await stripe.subscriptions.retrieve(subscriptionId) : null
  const expiresAt = subscription?.current_period_end
    ? new Date(subscription.current_period_end * 1000)
    : null

  const transaction = {
    _id: crypto.randomUUID(),
    vendorId,
    plan: 'premium',
    amount: session.amount_total ?? 0,
    currency: session.currency || 'usd',
    stripeSessionId: session.id,
    stripeSubscriptionId: subscriptionId,
    status: 'paid',
    createdAt: new Date(),
  }
  await db.collection('transactions').updateOne(
    { stripeSessionId: session.id },
    { $setOnInsert: transaction },
    { upsert: true },
  )
  await db.collection('user').updateOne(
    { _id: mongoIdFilter(vendorId), role: 'vendor' },
    {
      $set: {
        subscriptionPlan: 'premium',
        subscriptionExpiresAt: expiresAt,
        stripeSubscriptionId: subscriptionId,
      },
    },
  )
}

function getStripe() {
  return process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null
}

function validateService(service) {
  const categories = [
    'Photography & Videography',
    'Wedding Venues',
    'Decoration & Florist',
    'Catering Services',
    'Makeup & Styling',
    'Wedding Fashion',
  ]
  if (typeof service.serviceName !== 'string' || !service.serviceName.trim()) {
    return 'Service name is required.'
  }
  if (service.serviceName.length > 120) return 'Service name must be 120 characters or fewer.'
  if (!categories.includes(service.category)) return 'Choose a valid service category.'
  if (typeof service.description !== 'string' || !service.description.trim()) {
    return 'Service description is required.'
  }
  if (service.description.length > 4000) return 'Service description must be 4,000 characters or fewer.'
  if (
    typeof service.price !== 'number' && typeof service.price !== 'string' ||
    typeof service.price === 'string' && !service.price.trim() ||
    !Number.isFinite(Number(service.price)) ||
    Number(service.price) < 0
  ) {
    return 'Enter a valid service price.'
  }
  if (typeof service.location !== 'string' || !service.location.trim()) {
    return 'Service location is required.'
  }
  if (service.location.length > 120) return 'Service location must be 120 characters or fewer.'
  if (!Array.isArray(service.images) || !service.images.length) return 'Upload at least one service image.'
  if (service.images.length > 8 || service.images.some((image) => !isHttpUrl(image))) {
    return 'Upload up to 8 valid HTTP or HTTPS service images.'
  }
  return null
}

function normalizeImages(images) {
  if (!Array.isArray(images)) return []
  return images
    .filter(isHttpUrl)
    .slice(0, 8)
}

function isHttpUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function stringParam(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function numberParam(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function startServer() {
  await initializeDatabase()
  app.listen(port, () => {
    console.log(`WedPlan API running on port ${port}`)
  })
}

async function initializeDatabase() {
  if (!databasePromise) {
    databasePromise = mongoClient.connect().then(async () => {
      db = mongoClient.db(databaseName)
      await Promise.all([
        db.collection('services').createIndex({ status: 1, isActive: 1, category: 1, price: 1 }),
        db.collection('bookings').createIndex({ serviceId: 1, customerId: 1, eventDate: 1, status: 1 }),
        db.collection('transactions').createIndex({ stripeSessionId: 1 }, { unique: true, sparse: true }),
      ])
      return db
    })
  }
  return databasePromise
}

export default app

if (!process.env.VERCEL) {
  startServer().catch(async (error) => {
    console.error('Failed to start WedPlan API:', error)
    await mongoClient.close()
    process.exitCode = 1
  })
}
