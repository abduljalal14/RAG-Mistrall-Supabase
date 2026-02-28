const express = require('express');
const axios = require('axios');
const cors = require('cors');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { v4: uuidv4 } = require('uuid');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Konfigurasi Mistral API
const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY;
const MISTRAL_BASE_URL = 'https://api.mistral.ai/v1';

// Konfigurasi Supabase
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

// Fungsi untuk membuat embedding menggunakan Mistral API
async function createEmbedding(text) {
    try {
        const response = await axios.post(
            `${MISTRAL_BASE_URL}/embeddings`,
            {
                model: 'mistral-embed',
                input: [text]
            },
            {
                headers: {
                    'Authorization': `Bearer ${MISTRAL_API_KEY}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        return response.data.data[0].embedding;
    } catch (error) {
        console.error('Error creating embedding:', error.response?.data || error.message);
        throw new Error('Failed to create embedding');
    }
}

// Fungsi untuk mencari dokumen yang relevan dari Supabase
async function findRelevantDocuments(query, topK = 3) {
  try {
    // Use Supabase's vector similarity search directly
    const queryEmbedding = await createEmbedding(query);
    const embeddingStr = `[${queryEmbedding.join(',')}]`;
    
    // Use Supabase's vector operations
    const { data: documents, error } = await supabase.rpc('match_documents', {
      query_embedding: embeddingStr,
      match_threshold: 0.1, // Adjust as needed
      match_count: topK
    });
    
    if (error) throw error;
    
    return documents.map(doc => ({
      document: doc,
      similarity: doc.similarity
    }));
    
  } catch (error) {
    console.error('Error finding relevant documents:', error);
    return [];
  }
}

// Fungsi untuk generate response menggunakan Mistral Chat API
async function generateResponse(prompt, context = '') {
    console.log('Context: ', context)
    console.log('Pertanyaan: ', prompt)
    try {
        const systemPrompt = `Kamu adalah asisten AI yang membantu menjawab pertanyaan berdasarkan konteks yang diberikan. 
    Jika konteks tersedia, gunakan informasi dari konteks untuk menjawab pertanyaan. 
    Jika konteks tidak relevan atau tidak tersedia, jawab berdasarkan pengetahuan umummu.
    Berikan jawaban yang informatif dan akurat dalam bahasa Indonesia.`;

        const userPrompt = context
            ? `Konteks: ${context}\n\nPertanyaan: ${prompt}`
            : `Pertanyaan: ${prompt}`;

        const response = await axios.post(
            `${MISTRAL_BASE_URL}/chat/completions`,
            {
                model: 'mistral-small-latest',
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt }
                ],
                temperature: 0.7,
                max_tokens: 1000
            },
            {
                headers: {
                    'Authorization': `Bearer ${MISTRAL_API_KEY}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        return response.data.choices[0].message.content;
    } catch (error) {
        console.error('Error generating response:', error.response?.data || error.message);
        throw new Error('Failed to generate response');
    }
}

// Fungsi untuk menyimpan chat history
async function saveChatHistory(sessionId, userMessage, botResponse, documentsUsed = []) {
    try {
        const { error } = await supabase
            .from('chat_history')
            .insert({
                session_id: sessionId,
                user_message: userMessage,
                bot_response: botResponse,
                documents_used: documentsUsed,
                created_at: new Date().toISOString()
            });

        if (error) throw error;
    } catch (error) {
        console.error('Error saving chat history:', error);
    }
}

// Endpoint untuk menambahkan dokumen baru
app.post('/api/documents', async (req, res) => {
    try {
        const { title, content, tags = [] } = req.body;

        // Create embedding
        const embedding = await createEmbedding(content);

        // Convert to Postgres vector format string
        const embeddingVector = `[${embedding.join(',')}]`;

        // Insert document
        const { data, error } = await supabase
            .from('documents')
            .insert({
                title,
                content,
                tags,
                embedding: embeddingVector, // Send as string
                created_at: new Date().toISOString()
            })
            .select()
            .single();

        if (error) throw error;

        res.json({
            success: true,
            message: 'Document added successfully',
            document: {
                id: data.id,
                title: data.title,
                tags: data.tags,
                createdAt: data.created_at
            }
        });

    } catch (error) {
        console.error('Error adding document:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to add document'
        });
    }
});

// Endpoint untuk chat dengan RAG
app.post('/api/chat', async (req, res) => {
    try {
        const { message, sessionId = uuidv4() } = req.body;

        console.log('Message: ', message)
        console.log('Session ID: ', sessionId)
        if (!message) {
            return res.status(400).json({
                success: false,
                error: 'Message is required'
            });
        }

        // Cari dokumen yang relevan
        const relevantDocs = await findRelevantDocuments(message);
        // Gabungkan konteks dari dokumen yang relevan
        const context = relevantDocs
            .map(doc => `${doc.document.title}: ${doc.document.content}`)
            .join('\n\n');

        // Generate response
        const response = await generateResponse(message, context);

        // Simpan chat history
        const documentsUsed = relevantDocs.map(doc => ({
            id: doc.document.id,
            title: doc.document.title,
            similarity: doc.similarity
        }));

        await saveChatHistory(sessionId, message, response, documentsUsed);

        res.json({
            success: true,
            response,
            sessionId,
            context: relevantDocs.length > 0 ? {
                documentsUsed: relevantDocs.length,
                documents: relevantDocs.map(doc => ({
                    id: doc.document.id,
                    title: doc.document.title,
                    similarity: doc.similarity.toFixed(3)
                }))
            } : null
        });

    } catch (error) {
        console.error('Error in chat:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to process chat message'
        });
    }
});

// Endpoint untuk mendapatkan daftar dokumen
app.get('/api/documents', async (req, res) => {
    try {
        const { page = 1, limit = 10, search = '', tags = '' } = req.query;
        const offset = (page - 1) * limit;

        let query = supabase
            .from('documents')
            .select('id, title, tags, created_at, content', { count: 'exact' });

        // Filter berdasarkan search
        if (search) {
            query = query.or(`title.ilike.%${search}%,content.ilike.%${search}%`);
        }

        // Filter berdasarkan tags
        if (tags) {
            const tagArray = tags.split(',').map(tag => tag.trim());
            query = query.contains('tags', tagArray);
        }

        const { data, error, count } = await query
            .range(offset, offset + limit - 1)
            .order('created_at', { ascending: false });

        if (error) throw error;

        res.json({
            success: true,
            documents: data.map(doc => ({
                id: doc.id,
                title: doc.title,
                tags: doc.tags,
                createdAt: doc.created_at,
                contentLength: doc.content.length
            })),
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total: count,
                totalPages: Math.ceil(count / limit)
            }
        });

    } catch (error) {
        console.error('Error fetching documents:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch documents'
        });
    }
});

// Endpoint untuk mendapatkan dokumen berdasarkan ID
app.get('/api/documents/:id', async (req, res) => {
    try {
        const { id } = req.params;

        const { data, error } = await supabase
            .from('documents')
            .select('*')
            .eq('id', id)
            .single();

        if (error) {
            if (error.code === 'PGRST116') {
                return res.status(404).json({
                    success: false,
                    error: 'Document not found'
                });
            }
            throw error;
        }

        res.json({
            success: true,
            document: {
                id: data.id,
                title: data.title,
                content: data.content,
                tags: data.tags,
                createdAt: data.created_at
            }
        });

    } catch (error) {
        console.error('Error fetching document:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch document'
        });
    }
});

// Endpoint untuk mengupdate dokumen
app.put('/api/documents/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { title, content, tags } = req.body;

        if (!title || !content) {
            return res.status(400).json({
                success: false,
                error: 'Title and content are required'
            });
        }

        // Buat embedding baru jika content berubah
        const embedding = await createEmbedding(content);

        const { data, error } = await supabase
            .from('documents')
            .update({
                title,
                content,
                tags: tags || [],
                embedding,
                updated_at: new Date().toISOString()
            })
            .eq('id', id)
            .select()
            .single();

        if (error) {
            if (error.code === 'PGRST116') {
                return res.status(404).json({
                    success: false,
                    error: 'Document not found'
                });
            }
            throw error;
        }

        res.json({
            success: true,
            message: 'Document updated successfully',
            document: {
                id: data.id,
                title: data.title,
                tags: data.tags,
                updatedAt: data.updated_at
            }
        });

    } catch (error) {
        console.error('Error updating document:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to update document'
        });
    }
});

// Endpoint untuk menghapus dokumen
app.delete('/api/documents/:id', async (req, res) => {
    try {
        const { id } = req.params;

        const { error } = await supabase
            .from('documents')
            .delete()
            .eq('id', id);

        if (error) throw error;

        res.json({
            success: true,
            message: 'Document deleted successfully'
        });

    } catch (error) {
        console.error('Error deleting document:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to delete document'
        });
    }
});

// Endpoint untuk mendapatkan chat history
app.get('/api/chat/history/:sessionId', async (req, res) => {
    try {
        const { sessionId } = req.params;
        const { page = 1, limit = 50 } = req.query;
        const offset = (page - 1) * limit;

        const { data, error, count } = await supabase
            .from('chat_history')
            .select('*', { count: 'exact' })
            .eq('session_id', sessionId)
            .range(offset, offset + limit - 1)
            .order('created_at', { ascending: true });

        if (error) throw error;

        res.json({
            success: true,
            history: data,
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total: count,
                totalPages: Math.ceil(count / limit)
            }
        });

    } catch (error) {
        console.error('Error fetching chat history:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch chat history'
        });
    }
});

// Endpoint untuk mendapatkan semua session
app.get('/api/chat/sessions', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('chat_history')
            .select('session_id, created_at')
            .order('created_at', { ascending: false });

        if (error) throw error;

        // Group by session_id dan ambil timestamp terbaru
        const sessions = {};
        data.forEach(chat => {
            if (!sessions[chat.session_id] || new Date(chat.created_at) > new Date(sessions[chat.session_id].lastActivity)) {
                sessions[chat.session_id] = {
                    sessionId: chat.session_id,
                    lastActivity: chat.created_at
                };
            }
        });

        res.json({
            success: true,
            sessions: Object.values(sessions)
        });

    } catch (error) {
        console.error('Error fetching chat sessions:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch chat sessions'
        });
    }
});

// Endpoint untuk menghapus chat history
app.delete('/api/chat/history/:sessionId', async (req, res) => {
    try {
        const { sessionId } = req.params;

        const { error } = await supabase
            .from('chat_history')
            .delete()
            .eq('session_id', sessionId);

        if (error) throw error;

        res.json({
            success: true,
            message: 'Chat history deleted successfully'
        });

    } catch (error) {
        console.error('Error deleting chat history:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to delete chat history'
        });
    }
});

// Endpoint untuk mendapatkan statistik
app.get('/api/stats', async (req, res) => {
    try {
        // Hitung total dokumen
        const { count: documentsCount, error: docError } = await supabase
            .from('documents')
            .select('*', { count: 'exact', head: true });

        if (docError) throw docError;

        // Hitung total chat messages
        const { count: chatCount, error: chatError } = await supabase
            .from('chat_history')
            .select('*', { count: 'exact', head: true });

        if (chatError) throw chatError;

        // Hitung total sessions
        const { data: sessions, error: sessionError } = await supabase
            .from('chat_history')
            .select('session_id');

        if (sessionError) throw sessionError;

        const uniqueSessions = new Set(sessions.map(s => s.session_id)).size;

        res.json({
            success: true,
            stats: {
                totalDocuments: documentsCount || 0,
                totalChatMessages: chatCount || 0,
                totalSessions: uniqueSessions || 0,
                serverUptime: process.uptime()
            }
        });

    } catch (error) {
        console.error('Error fetching stats:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch statistics'
        });
    }
});

// Health check endpoint
app.get('/api/health', async (req, res) => {
    try {
        // Test koneksi ke Supabase
        const { error } = await supabase
            .from('documents')
            .select('count', { count: 'exact', head: true });

        if (error) throw error;

        res.json({
            success: true,
            message: 'RAG AI Server is running',
            timestamp: new Date().toISOString(),
            database: 'Connected to Supabase',
            services: {
                mistral: 'Available',
                supabase: 'Connected'
            }
        });

    } catch (error) {
        res.status(503).json({
            success: false,
            message: 'Service partially unavailable',
            timestamp: new Date().toISOString(),
            error: error.message
        });
    }
});

// Error handling middleware
app.use((err, req, res, next) => {
    console.error(err.stack);
    res.status(500).json({
        success: false,
        error: 'Something went wrong!'
    });
});

// 404 handler
app.use('*', (req, res) => {
    res.status(404).json({
        success: false,
        error: 'Endpoint not found'
    });
});

// Start server
app.listen(PORT, () => {
    console.log(`🚀 RAG AI Server running on port ${PORT}`);
    console.log(`📚 Documents API: http://localhost:${PORT}/api/documents`);
    console.log(`💬 Chat API: http://localhost:${PORT}/api/chat`);
    console.log(`📊 Stats API: http://localhost:${PORT}/api/stats`);
    console.log(`❤️ Health Check: http://localhost:${PORT}/api/health`);
    console.log(`🗃️ Database: Supabase`);
});

module.exports = app;
